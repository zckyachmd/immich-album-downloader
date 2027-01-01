import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = fileURLToPath(new URL("../../", import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"));

test("both npm command names share the built CLI and package version", t => {
  for (const command of ["iad", "immich-album-downloader"]) {
    assert.equal(path.normalize(pkg.bin[command]), "dist/main.js");
    assert.equal(path.normalize(lock.packages[""].bin[command]), "dist/main.js");
  }
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[""].version, pkg.version);
  if (process.platform === "win32") return;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "immich-bin-test-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("IMMICH_")));
  Object.assign(env, { HOME: scratch, IMMICH_CONFIG_DIR: path.join(scratch, "config"), IMMICH_STATE_DIR: path.join(scratch, "state"), IMMICH_CACHE_DIR: path.join(scratch, "cache") });
  for (const command of ["iad", "immich-album-downloader"]) {
    const bin = path.join(scratch, command);
    fs.symlinkSync(path.join(root, "dist/main.js"), bin);
    const version = spawnSync(process.execPath, [bin, "--version"], { cwd: scratch, env, encoding: "utf8" });
    assert.equal(version.status, 0);
    assert.equal(version.stdout.trim(), pkg.version);
    const help = spawnSync(process.execPath, [bin, "--help"], { cwd: scratch, env, encoding: "utf8" });
    assert.equal(help.status, 0);
    assert.ok(help.stdout.startsWith(`Usage: ${command} `));
  }
  assert.deepEqual(fs.readdirSync(scratch).sort(), ["iad", "immich-album-downloader"]);
});
