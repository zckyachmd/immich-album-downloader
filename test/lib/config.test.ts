import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { resolveConfig, validateConfig } from "../../src/lib/config";
import { resolveRuntimeConfig } from "../../src/config/runtime";
import { BODY_IDLE_TIMEOUT_MS, HEADER_TIMEOUT_MS, requestTimeoutMs } from "../../src/lib/timeouts";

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
      downloadTimeout: 180000,
      defaultOutput: "./downloads",
    });
  });

  test("original timeout defaults and bounded explicit overrides match runtime and legacy configuration", async () => {
    const keyDir = tempDir();
    const keyFile = path.join(keyDir, "key");
    fs.writeFileSync(keyFile, "fake-timeout-key-for-test\n", { mode: 0o600 });
    const names = ["IMMICH_API_KEY", "IMMICH_API_KEY_FILE", "IMMICH_BASE_URL", "IMMICH_DOWNLOAD_TIMEOUT", "IMMICH_SSL_VERIFY", "IMMICH_STATE_DIR"];
    const before = Object.fromEntries(names.map(name => [name, process.env[name]]));
    try {
      for (const name of names) delete process.env[name];
      process.env.IMMICH_STATE_DIR = path.join(keyDir, "state");
      const opts = { ephemeral: true, baseUrl: "https://example.test", apiKeyFile: keyFile, output: path.join(keyDir, "media") };
      const input = { apiKey: "fake-timeout-key-for-test", baseUrl: opts.baseUrl };
      assert.equal((await resolveRuntimeConfig(opts)).downloadTimeout, 180000);
      assert.equal(validateConfig(input).downloadTimeout, 180000);
      for (const timeout of [5000, 600000]) {
        process.env.IMMICH_DOWNLOAD_TIMEOUT = String(timeout);
        assert.equal((await resolveRuntimeConfig(opts)).downloadTimeout, timeout);
        assert.equal(validateConfig({ ...input, downloadTimeout: timeout }).downloadTimeout, timeout);
      }
      process.env.IMMICH_DOWNLOAD_TIMEOUT = "600001";
      await assert.rejects(resolveRuntimeConfig(opts), /Invalid numeric download preference/);
      assert.throws(() => validateConfig({ ...input, downloadTimeout: 600001 }));
      assert.equal(requestTimeoutMs("original", 180000), 180000);
      assert.equal(requestTimeoutMs("metadata", 180000), 30000);
      assert.equal(requestTimeoutMs("metadata", 5000), 5000);
      assert.equal(HEADER_TIMEOUT_MS, 10000);
      assert.equal(BODY_IDLE_TIMEOUT_MS, 15000);
    } finally {
      for (const name of names) {
        if (before[name] === undefined) delete process.env[name];
        else process.env[name] = before[name];
      }
    }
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
