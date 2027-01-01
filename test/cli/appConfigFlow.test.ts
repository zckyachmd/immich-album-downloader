import { afterEach, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { runDownloader } from "../../src/core/downloader";

const cwd = process.cwd();
const originalConsoleLog = console.log;
const originalFetch = globalThis.fetch;
let tempDirs: string[] = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "iad-app-config-flow-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  console.log = originalConsoleLog;
  globalThis.fetch = originalFetch;
  mock.restoreAll();
  process.chdir(cwd);
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs = [];
});

describe("app config flow", () => {
  test("health check failure is not saved", async () => {
    console.log = mock.fn(() => {}) as unknown as typeof console.log;
    const dir = tempDir();
    process.chdir(dir);
    const fetch = mock.fn(async () => new Response("fixture unavailable", { status: 503 }));
    globalThis.fetch = fetch as typeof globalThis.fetch;

    await assert.rejects(runDownloader(
        { all: true, interactive: false },
        {
          apiKey: "fake-api-key-for-tests",
          baseUrl: "https://example.test",
          defaultOutput: "./downloads",
          sslVerify: true,
          concurrency: 5,
          maxRetries: 0,
          downloadTimeout: 5000,
          saveConfig: true,
        }
      ));

    assert.strictEqual(fetch.mock.callCount(), 1);
    assert.strictEqual(String(fetch.mock.calls[0].arguments[0]), "https://example.test/api/server/version");
    assert.strictEqual(fs.existsSync(".env"), false);
  });
});
