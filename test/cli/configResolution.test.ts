import { afterEach, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

const cwd = process.cwd();
const isTTY = process.stdin.isTTY;
let tempDirs: string[] = [];
let promptResult = {};
const promptForConfig = mock.fn(() => Promise.resolve(promptResult));

mock.module(new URL("../../src/cli/prompts.ts", import.meta.url).href, { namedExports: { promptForConfig } });

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "iad-config-resolution-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  promptForConfig.mock.resetCalls();
  process.chdir(cwd);
  Object.defineProperty(process.stdin, "isTTY", { value: isTTY, configurable: true });
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs = [];
});

describe("config resolution", () => {
  test("missing config prompts in interactive mode", async () => {
    promptResult = {
      apiKey: "fake-prompt-api-key",
      baseUrl: "https://prompt.example.com",
      saveConfig: false,
    };
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });

    const { resolveConfig } = await import("../../src/lib/config");
    const config = await resolveConfig({}, {});

    assert.strictEqual(promptForConfig.mock.callCount(), 1);
    assert.strictEqual(config.apiKey, "fake-prompt-api-key");
    assert.strictEqual(config.baseUrl, "https://prompt.example.com");
  });

  test("invalid prompt result is not saved", async () => {
    const dir = tempDir();
    process.chdir(dir);
    promptResult = {
      apiKey: "short",
      baseUrl: "https://prompt.example.com",
      saveConfig: true,
    };
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });

    const { resolveConfig } = await import("../../src/lib/config");

    await assert.rejects(resolveConfig({}, {}), /IMMICH_API_KEY appears to be invalid/);
    assert.strictEqual(fs.existsSync(".env"), false);
  });
});
