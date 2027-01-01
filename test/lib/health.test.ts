import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { checkHealth, checkHealthOrThrow } from "../../src/lib/health";
import { rateLimiter } from "../../src/lib/rateLimiter";
import { APIError, CompatibilityError } from "../../src/lib/errors";
const original = globalThis.fetch;
const config = () => ({ apiKey: "fake-api-key-for-tests", baseUrl: "https://example.test", defaultOutput: "./downloads", sslVerify: true, concurrency: 5, maxRetries: 0, downloadTimeout: 1000 });
function json(value: unknown, status = 200) { return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } }); }
beforeEach(() => rateLimiter.reset());
afterEach(() => { globalThis.fetch = original; });
describe("Immich health", () => {
  test("public version first with no key; authenticated album listing, no ServerAbout permission", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input, init) => {
      const url = String(input); calls.push(url);
      const headers = new Headers(init?.headers);
      if (url.endsWith("/server/version")) { assert.strictEqual(headers.has("x-api-key"), false); return json({ major: 4, minor: 0, patch: 1, prerelease: null, featureLevel: 1 }); }
      assert.strictEqual(headers.get("x-api-key"), config().apiKey);
      return json([]);
    }) as typeof fetch;
    assert.strictEqual(await checkHealth(config()), true);
    assert.deepStrictEqual(calls, ["https://example.test/api/server/version", "https://example.test/api/albums"]);
  });
  test("not found or HTML version response fails without fallback", async () => {
    let calls = 0;
    globalThis.fetch = (async () => { calls++; return json({}, 404); }) as typeof fetch;
    assert.strictEqual(await checkHealth(config()), false); assert.strictEqual(calls, 1);
  });
  test("auth failure preserves status, unsupported preserves compatibility reason", async () => {
    globalThis.fetch = (async input => String(input).endsWith("/server/version") ? json({ major: 2, minor: 0, patch: 0 }) : json({}, 403)) as typeof fetch;
    await assert.rejects(checkHealthOrThrow(config()), APIError);
    globalThis.fetch = (async () => json({ major: 2, minor: 99, patch: 0 })) as typeof fetch;
    await assert.rejects(checkHealthOrThrow(config()), CompatibilityError);
  });
});
