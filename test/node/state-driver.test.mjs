import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { buildSync } from "esbuild";

test("Node SQLite driver uses isolated credential/destination state and no implicit old database", t => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "immich-db-scope-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = `
    import { configureStateScope, runtimeStateDirectory } from "./src/config/runtime";
    const cfg = { apiKey: process.argv[2], baseUrl: "https://fixture.example.test", defaultOutput: process.argv[3], sslVerify: true, concurrency: 1, maxRetries: 0, downloadTimeout: 5000 };
    configureStateScope(cfg, "test-profile");
    const db = await import("./src/lib/db");
    if (process.argv[4] === "write") await db.markAssetAsDownloaded("asset", "album", "hash", cfg.defaultOutput);
    const found = await db.assetAlreadyDownloaded("asset", "album", "hash", cfg.defaultOutput);
    let switched = false;
    try { configureStateScope({ ...cfg, apiKey: "different-synthetic-key" }, "test-profile"); switched = true; } catch {}
    console.log(JSON.stringify({ found, switched, state: runtimeStateDirectory() }));
    db.closeDatabase();
  `;
  const script = path.join(dir, "state.mjs");
  buildSync({ stdin: { contents: source, resolveDir: process.cwd(), sourcefile: "state-fixture.ts", loader: "ts" }, outfile: script, bundle: true, platform: "node", target: "node24", format: "esm" });
  const env = { ...process.env, IMMICH_CONFIG_DIR: path.join(dir, "config"), IMMICH_STATE_DIR: path.join(dir, "state"), IMMICH_CACHE_DIR: path.join(dir, "cache") };
  const firstOutput = path.join(dir, "out-a");
  const secondOutput = path.join(dir, "out-b");
  const run = (key, output, action = "read") => {
    const r = spawnSync(process.execPath, [script, key, output, action], { cwd: dir, env, encoding: "utf8", timeout: 10000 });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!r.stdout.includes(key) && !r.stderr.includes(key));
    return JSON.parse(r.stdout);
  };
  const first = run("synthetic-secret-a", firstOutput, "write");
  assert.equal(first.found, true);
  assert.equal(first.switched, false);
  assert.ok(first.state.startsWith(path.join(dir, "state", "downloads")));
  assert.equal(run("synthetic-secret-a", firstOutput).found, true);
  const differentKey = run("synthetic-secret-b", firstOutput);
  const differentOutput = run("synthetic-secret-a", secondOutput);
  assert.equal(differentKey.found, false);
  assert.equal(differentOutput.found, false);
  assert.notEqual(differentKey.state, first.state);
  assert.notEqual(differentOutput.state, first.state);
  assert.equal(fs.existsSync(path.join(dir, "data", "downloads.db")), false);
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(first.state, "downloads.db")).mode & 0o777, 0o600);
});
