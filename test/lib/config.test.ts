import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { resolveConfig, validateConfig } from "../../src/lib/config";

const env = {
  IMMICH_API_KEY: "fake-api-key-for-tests",
  IMMICH_BASE_URL: "https://example.com/",
};

const cwd = process.cwd();
let tempDirs: string[] = [];

afterEach(() => {
  process.chdir(cwd);
  delete process.env.IMMICH_API_KEY;
  delete process.env.IMMICH_BASE_URL;
  delete process.env.IMMICH_CONCURRENCY;
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs = [];
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "iad-config-resolver-"));
  tempDirs.push(dir);
  return dir;
}

describe("config", () => {
  test("config module imports without env", () => {
    assert.strictEqual(typeof validateConfig, "function");
  });

  test("validates config structure", () => {
    const config = validateConfig({ apiKey: env.IMMICH_API_KEY, baseUrl: env.IMMICH_BASE_URL });

    assert.deepStrictEqual(config, {
      apiKey: "fake-api-key-for-tests",
      baseUrl: "https://example.com",
      sslVerify: true,
      concurrency: 5,
      maxRetries: 3,
      downloadTimeout: 30000,
      defaultOutput: "./downloads",
    });
  });

  test("argv overrides env", async () => {
    const config = await resolveConfig(
      { "api-key": "fake-flag-api-key", "base-url": "https://flag.example.com" },
      env
    );

    assert.strictEqual(config.apiKey, "fake-flag-api-key");
    assert.strictEqual(config.baseUrl, "https://flag.example.com");
  });

  test("throws cleanly without config in non-interactive mode", async () => {
    await assert.rejects(resolveConfig({ interactive: false }, {}), /Example: immich\-album\-downloader \-\-base\-url https:\/\/immich\.example\.com \-\-api\-key your\-api\-key \-\-all/);
  });

  test("flags override .env", async () => {
    const dir = tempDir();
    process.chdir(dir);
    fs.writeFileSync(
      ".env",
      [
        "IMMICH_API_KEY=fake-env-file-api-key",
        "IMMICH_BASE_URL=https://env-file.example.com/",
        "IMMICH_CONCURRENCY=9",
        "",
      ].join("\n")
    );

    const config = await resolveConfig(
      {
        interactive: false,
        "api-key": "fake-flag-api-key",
        "base-url": "https://flag.example.com/",
        concurrency: 7,
      },
      process.env
    );

    assert.strictEqual(config.apiKey, "fake-flag-api-key");
    assert.strictEqual(config.baseUrl, "https://flag.example.com");
    assert.strictEqual(config.concurrency, 7);
  });

  test("loads existing .env when env argument is process.env", async () => {
    const dir = tempDir();
    process.chdir(dir);
    fs.writeFileSync(
      ".env",
      [
        "IMMICH_API_KEY=fake-env-file-api-key",
        "IMMICH_BASE_URL=https://env-file.example.com/",
        "IMMICH_CONCURRENCY=9",
        "",
      ].join("\n")
    );

    const config = await resolveConfig({ interactive: false }, process.env);

    assert.strictEqual(config.apiKey, "fake-env-file-api-key");
    assert.strictEqual(config.baseUrl, "https://env-file.example.com");
    assert.strictEqual(config.concurrency, 9);
  });

  test("reset-config removes saved config before resolving", async () => {
    const dir = tempDir();
    process.chdir(dir);
    fs.writeFileSync(
      ".env",
      [
        "UNKNOWN=kept",
        "IMMICH_API_KEY=fake-env-file-api-key",
        "IMMICH_BASE_URL=https://env-file.example.com/",
        "",
      ].join("\n")
    );

    await assert.rejects(resolveConfig({ "reset-config": true, interactive: false }, {}), /Missing IMMICH_API_KEY/);
    assert.strictEqual(fs.readFileSync(".env", "utf8"), "UNKNOWN=kept\n");
  });

  test("blocks HTTP in production by default", () => {
    assert.throws(() =>
      validateConfig(
        { apiKey: env.IMMICH_API_KEY, baseUrl: "http://example.com/api" },
        { NODE_ENV: "production" }
      ), /IMMICH_BASE_URL must use HTTPS in production environment/);
  });

  test("allows HTTP when IMMICH_ALLOW_INSECURE_HTTP=true", () => {
    const config = validateConfig(
      { apiKey: env.IMMICH_API_KEY, baseUrl: "http://immich-server:2283/api" },
      { NODE_ENV: "production", IMMICH_ALLOW_INSECURE_HTTP: "true" }
    );
    assert.strictEqual(config.baseUrl, "http://immich-server:2283/api");
  });

  test("allows HTTP in non-production environments", () => {
    const config = validateConfig(
      { apiKey: env.IMMICH_API_KEY, baseUrl: "http://example.com/api" },
      { NODE_ENV: "development" }
    );
    assert.strictEqual(config.baseUrl, "http://example.com/api");
  });
});
