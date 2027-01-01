import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { downloadAssetById, getAlbums, getAssetsByAlbumId } from "../../src/lib/api";
import { cancellationToken } from "../../src/lib/cancellation";
import { rateLimiter } from "../../src/lib/rateLimiter";
import { APIError, CompatibilityError, ConfigurationError, ContractError, IncompleteEnumerationError, NetworkError } from "../../src/lib/errors";
import { ImmichReadClient } from "../../src/immich/client";
import { contractManifest } from "../../src/immich/contracts/manifest";
import { normalizeApiBase } from "../../src/immich/transport";

const originalFetch = globalThis.fetch;
const ALBUM = "11111111-1111-4111-8111-111111111111";
const OTHER = "33333333-3333-4333-8333-333333333333";
const ASSET = (i: number) => `22222222-2222-4222-8222-${String(i).padStart(12, "0")}`;
const config = () => ({ apiKey: "fake-key-for-contract-tests", baseUrl: "https://example.test", defaultOutput: "./downloads", sslVerify: true, concurrency: 5, maxRetries: 0, downloadTimeout: 2000 });
const version = (major = 4, minor = 0, patch = 1) => ({ major, minor, patch, ...(major >= 3 ? { prerelease: null } : {}), ...(major >= 4 ? { featureLevel: 1 } : {}) });
const album = (assetCount = 1, albumId = ALBUM, updatedAt = "2025-01-01T00:00:00.000Z") => ({ id: albumId, albumName: "Synthetic album", assetCount, updatedAt });
const asset = (i: number) => ({ id: ASSET(i), originalFileName: `fixture-${i}.jpg`, type: "IMAGE", checksum: Buffer.alloc(20, 1).toString("base64"), exifInfo: { fileSizeInByte: 4 } });
function json(value: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...headers } });
}
type Call = { url: string; init: RequestInit; path: string };
function intercept(handler: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const call = { url, init, path: new URL(url).pathname + new URL(url).search };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return calls;
}
const readHeaders = (init: RequestInit) => new Headers(init.headers);
async function collect(client: ImmichReadClient, id = ALBUM) {
  const result = [];
  for await (const item of client.listAlbumAssets(id)) result.push(item);
  return result;
}
function fixture(tag: string) {
  const file = path.join(import.meta.dirname, "../contract/fixtures/immich", tag, "responses.json");
  return JSON.parse(fs.readFileSync(file, "utf8"));
}
beforeEach(() => {
  cancellationToken.cancelled = false;
  cancellationToken.reason = null;
  cancellationToken.listeners = [];
  rateLimiter.reset();
});
afterEach(() => { globalThis.fetch = originalFetch; });

describe("Immich strict contract adapters", () => {
  for (const contract of contractManifest) {
    test(`${contract.tag}: ${contract.family} membership and read-only transport`, async () => {
      const c = config();
      const f = fixture(contract.tag);
      const bytes = fs.readFileSync(path.join(import.meta.dirname, "../contract/fixtures/immich", contract.tag, "responses.json"));
      assert.strictEqual(createHash("sha256").update(bytes).digest("hex"), contract.fixtureSha256);
      let page = 0;
      const calls = intercept(({ path, init }) => {
        const headers = readHeaders(init);
        assert.strictEqual(init.redirect, "manual");
        if (path === "/api/server/version") { assert.strictEqual(headers.has("x-api-key"), false); return json(f.version); }
        assert.strictEqual(headers.get("x-api-key"), c.apiKey);
        if (path === "/api/albums") return json(f.listing);
        if (path === `/api/albums/${ALBUM}${contract.family === "embedded" ? "?withoutAssets=false" : ""}`) return json(f.detail);
        if (path === "/api/search/metadata") {
          assert.strictEqual(init.method, "POST");
          const body = JSON.parse(String(init.body));
          if (contract.family === "flat-page") assert.deepStrictEqual(body, { albumIds: [ALBUM], page: page + 1, size: 1000, withExif: true });
          else assert.deepStrictEqual(body, { filter: { albumIds: { any: [ALBUM] } }, size: 1000, withExif: true, ...(page ? { cursor: "opaque-fixture-cursor" } : {}) });
          return json(f.pages[page++]);
        }
        if (path === `/api/assets/${ASSET(1)}/original`) return new Response("test", { headers: { "content-type": "application/octet-stream", "content-length": "4" } });
        throw new Error("Unexpected fixture path");
      });
      assert.deepStrictEqual((await getAlbums(c)).map(a => a.id), [ALBUM]);
      const member = await getAssetsByAlbumId(c, ALBUM);
      assert.deepStrictEqual(member.map(a => a.id), [ASSET(1), ASSET(2)]);
      assert.partialDeepStrictEqual(member[0], { originalFileName: "fixture-1.jpg", type: "IMAGE" });
      const client = await ImmichReadClient.connect(c);
      assert.strictEqual(client.getServerInfo().version, contract.tag);
      const original = await client.openOriginal(ASSET(1));
      assert.strictEqual(await new Response(original.body).text(), "test");
      await original.close();
      assert.strictEqual(calls.every(x => new URL(x.url).origin === "https://example.test"), true);
    });
  }
  test("flat page ignores per-page total and completes >1000 assets only at explicit null", async () => {
    let page = 0;
    const calls = intercept(({ path }) => {
      if (path.endsWith("/version")) return json(version(3, 0, 0));
      if (path.includes("/albums/")) return json(album(1001));
      page++;
      const items = page === 1 ? Array.from({ length: 1000 }, (_, i) => asset(i + 1)) : [asset(1001)];
      return json({ assets: { count: items.length, total: items.length, items, nextPage: page === 1 ? "2" : null } });
    });
    const result = await collect(await ImmichReadClient.connect(config()));
    assert.strictEqual(result.length, 1001);
    assert.strictEqual(result[0].checksumAlgorithm, "unknown");
    assert.strictEqual((calls.filter(x => x.path === "/api/search/metadata")).length, 2);
  });
  test("cursor preserves opaque token and >1000 memberships without page/total heuristics", async () => {
    let page = 0;
    intercept(({ path, init }) => {
      if (path.endsWith("/version")) return json(version());
      if (path.includes("/albums/")) return json(album(1001));
      const body = JSON.parse(String(init.body));
      assert.strictEqual(body.page, undefined); assert.strictEqual(body.albumIds, undefined);
      if (page === 1) assert.strictEqual(body.cursor, "opaque_/+==?&");
      const items = page++ === 0 ? Array.from({ length: 1000 }, (_, i) => asset(i + 1)) : [asset(1001)];
      return json({ assets: { count: items.length, items, nextPage: null, nextCursor: page === 1 ? "opaque_/+==?&" : null } });
    });
    assert.strictEqual((await collect(await ImmichReadClient.connect(config()))).length, 1001);
  });
  for (const bad of [
    { count: 1, items: [asset(1)], nextPage: "1" },
    { count: 1, items: [asset(1)] },
    { count: 0, items: [], nextPage: "2" },
    { count: 2, items: [asset(1)], nextPage: null },
    { count: 1, items: [asset(1)], nextPage: null, nextCursor: "mixed" },
  ]) {
    test(`flat malformed continuation/count fails: ${JSON.stringify(Object.keys(bad))}/${bad.nextPage}`, async () => {
      intercept(({ path }) => path.endsWith("/version") ? json(version(3, 0, 0)) : path.includes("/albums/") ? json(album()) : json({ assets: bad }));
      await assert.rejects(collect(await ImmichReadClient.connect(config())), IncompleteEnumerationError);
    });
  }
  test("repeated cursor and duplicate continuation membership fail closed", async () => {
    let page = 0;
    intercept(({ path }) => path.endsWith("/version") ? json(version()) : path.includes("/albums/") ? json(album(2)) : json({ assets: { count: 1, items: [asset(++page)], nextPage: null, nextCursor: "same" } }));
    await assert.rejects(collect(await ImmichReadClient.connect(config())), /cursor/);
    rateLimiter.reset();
    page = 0;
    intercept(({ path }) => path.endsWith("/version") ? json(version()) : path.includes("/albums/") ? json(album(2)) : json({ assets: { count: 1, items: [asset(1)], nextPage: null, nextCursor: page++ === 0 ? "new" : null } }));
    await assert.rejects(collect(await ImmichReadClient.connect(config())), /Duplicate/);
  });
  test("embedded missing assets is error, not search fallback", async () => {
    const calls = intercept(({ path }) => path.endsWith("/version") ? json(version(2, 0, 0)) : json(album(0)));
    await assert.rejects(getAssetsByAlbumId(config(), ALBUM), IncompleteEnumerationError);
    assert.strictEqual(calls.some(x => x.path.includes("/search/")), false);
  });
  test("real empty membership is valid, mismatched detail count is incomplete", async () => {
    intercept(({ path }) => path.endsWith("/version") ? json(version(2, 0, 0)) : json({ ...album(0), assets: [] }));
    assert.deepStrictEqual(await getAssetsByAlbumId(config(), ALBUM), []);
    intercept(({ path }) => path.endsWith("/version") ? json(version(2, 0, 0)) : json({ ...album(1), assets: [] }));
    await assert.rejects(getAssetsByAlbumId(config(), ALBUM), IncompleteEnumerationError);
  });
  test("album count drift and mismatched identity are incomplete", async () => {
    let checks = 0;
    intercept(({ path }) => path.endsWith("/version") ? json(version()) : path.includes("/albums/") ? json(album(checks++ ? 2 : 1)) : json({ assets: { count: 1, items: [asset(1)], nextPage: null, nextCursor: null } }));
    await assert.rejects(getAssetsByAlbumId(config(), ALBUM), IncompleteEnumerationError);
    intercept(({ path }) => path.endsWith("/version") ? json(version()) : json(album(1, OTHER)));
    await assert.rejects(getAssetsByAlbumId(config(), ALBUM), /identity/);
  });
  test("unknown/early/prerelease contracts fail before auth; no alternate endpoints", async () => {
    for (const v of [version(1, 90, 0), version(2, 7, 0), version(5, 0, 0), { ...version(), prerelease: 1 }]) {
      rateLimiter.reset();
      const calls = intercept(() => json(v));
      await assert.rejects(getAlbums(config()), CompatibilityError);
      assert.strictEqual((calls).length, 1);
      assert.strictEqual(readHeaders(calls[0].init).has("x-api-key"), false);
    }
  });
  test("invalid IDs/types and malformed JSON fail strictly", async () => {
    intercept(({ path }) => path.endsWith("/version") ? json(version(2, 0, 0)) : json([{ ...album(), id: "../unexpected" }]));
    await assert.rejects(getAlbums(config()), ContractError);
    intercept(({ path }) => path.endsWith("/version") ? json(version(2, 0, 0)) : json({ ...album(), assets: [{ ...asset(1), type: "unknown" }] }));
    await assert.rejects(getAssetsByAlbumId(config(), ALBUM), ContractError);
    intercept(() => new Response("{", { headers: { "content-type": "application/json" } }));
    await assert.rejects(getAlbums(config()), ContractError);
  });
  test("auth failures and redirects are not retried or forwarded", async () => {
    for (const status of [401, 403, 302]) {
      const calls = intercept(({ path }) => path.endsWith("/version") ? json(version()) : json({ message: "secret server body" }, status, { location: "https://other.test/" }));
      await assert.rejects(getAlbums({ ...config(), maxRetries: 3 }), APIError);
      assert.strictEqual((calls).length, 2);
      assert.strictEqual(calls.every(x => new URL(x.url).origin === "https://example.test"), true);
    }
  });
  test("read metadata retries only permitted transient status with bounded Retry-After", async () => {
    let calls = 0;
    intercept(({ path }) => {
      if (path.endsWith("/version")) return json(version());
      return ++calls === 1 ? json({}, 429, { "retry-after": "0" }) : json([album()]);
    });
    assert.strictEqual((await getAlbums({ ...config(), maxRetries: 1 })).length, 1);
    assert.strictEqual(calls, 2);
  });
  test("original HTTP Retry-After metadata is not shortened or retried internally", async () => {
    let originals = 0;
    intercept(({ path }) => path.endsWith("/version") ? json(version()) : (++originals, json({}, 429, { "retry-after": "60" })));
    const client = await ImmichReadClient.connect({ ...config(), maxRetries: 3 });
    try { await client.openOriginal(ASSET(1)); throw new Error("expected error"); }
    catch (err) { assert.ok((err) instanceof APIError); assert.strictEqual((err as APIError).retryAfterMs, 60_000); }
    assert.strictEqual(originals, 1);
  });
  test("profile endpoint change re-discovers version before sending credentials", async () => {
    const c = config();
    const calls = intercept(({ url, path, init }) => {
      const host = new URL(url).hostname;
      if (path.endsWith("/version")) {
        assert.strictEqual(readHeaders(init).has("x-api-key"), false);
        return json(host === "example.test" ? version() : version(2, 0, 0));
      }
      return json([album()]);
    });
    await getAlbums(c);
    c.baseUrl = "https://other.test";
    await getAlbums(c);
    assert.deepStrictEqual(calls.map(x => [new URL(x.url).hostname, x.path]), [
      ["example.test", "/api/server/version"], ["example.test", "/api/albums"],
      ["other.test", "/api/server/version"], ["other.test", "/api/albums"],
    ]);
  });
  test("base URL rejects credentials, query, non-HTTP and implicit plain HTTP", () => {
    for (const raw of ["https://user:secret@example.test", "https://example.test?key=foo", "file:///tmp", "http://localhost"]) assert.throws(() => normalizeApiBase(raw, {}));
    assert.strictEqual(normalizeApiBase("http://localhost:2283/immich/", { IMMICH_ALLOW_INSECURE_HTTP: "true" }), "http://localhost:2283/immich/api");
    assert.strictEqual(normalizeApiBase("https://example.test/immich/api/"), "https://example.test/immich/api");
  });
  test("opening original never retries; representation and length checked; close safe", async () => {
    let calls = 0;
    intercept(({ path }) => path.endsWith("/version") ? json(version()) : (++calls, json({}, 503)));
    const client = await ImmichReadClient.connect({ ...config(), maxRetries: 3 });
    await assert.rejects(client.openOriginal(ASSET(1)), APIError);
    assert.strictEqual(calls, 1);
    intercept(({ path }) => path.endsWith("/version") ? json(version()) : new Response("x", { headers: { "content-type": "text/html" } }));
    await assert.rejects((await ImmichReadClient.connect(config())).openOriginal(ASSET(1)), ContractError);
    intercept(({ path }) => path.endsWith("/version") ? json(version()) : new Response("abc", { headers: { "content-type": "application/octet-stream", "content-length": "4" } }));
    const stream = await (await ImmichReadClient.connect(config())).openOriginal(ASSET(1));
    await assert.rejects(new Response(stream.body).text(), ContractError);
    await stream.close();
  });
  test("stalled metadata body hits deadline and is not retried", async () => {
    let calls = 0;
    intercept(() => {
      calls++;
      return new Response(new ReadableStream({ pull() { return new Promise(() => {}); } }), { headers: { "content-type": "application/json" } });
    });
    await assert.rejects(ImmichReadClient.connect({ ...config(), maxRetries: 3, downloadTimeout: 20 }), NetworkError);
    assert.strictEqual(calls, 1);
  });
  test("legacy original writer facade returns true for compatibility (P2 replacement required)", async () => {
    intercept(({ path }) => path.endsWith("/version") ? json(version()) : new Response("test", { headers: { "content-type": "application/octet-stream", "content-length": "4" } }));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "immich-p1-"));
    const dest = path.join(dir, "fixture.bin");
    try { assert.strictEqual(await downloadAssetById(config(), ASSET(1), dest, 1), true); assert.strictEqual(fs.readFileSync(dest, "utf8"), "test"); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
test("TLS verification cannot be disabled; no request is dispatched", async () => {
  let requests = 0;
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async () => { requests++; throw new Error("unexpected request"); }) as typeof globalThis.fetch;
    await assert.rejects(ImmichReadClient.connect({ ...config(), sslVerify: false }), ConfigurationError);
    assert.strictEqual(requests, 0);
  } finally {
    globalThis.fetch = original;
  }
});
