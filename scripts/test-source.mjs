import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

// Source characterization exercises legacy config and cwd behavior, but must
// never read or write a developer's real profiles, environment, or home.
const project = fileURLToPath(new URL("../", import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "immich-source-test-"));
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  !name.startsWith("IMMICH_") && !["DEFAULT_OUTPUT", "VERBOSE", "NODE_ENV", "NODE_OPTIONS"].includes(name)));
for (const name of ["home", "config", "state", "cache", "cwd", "tmp"]) fs.mkdirSync(path.join(root, name), { mode: 0o700 });
Object.assign(env, {
  HOME: path.join(root, "home"), USERPROFILE: path.join(root, "home"),
  TMPDIR: path.join(root, "tmp"), TMP: path.join(root, "tmp"), TEMP: path.join(root, "tmp"),
  IMMICH_CONFIG_DIR: path.join(root, "config"), IMMICH_STATE_DIR: path.join(root, "state"),
  IMMICH_CACHE_DIR: path.join(root, "cache"), IMMICH_API_KEY: "fake-api-key-for-tests",
  IMMICH_BASE_URL: "https://example.com",
});
const files = ["cli", "core", "lib"].flatMap(name => fs.readdirSync(path.join(project, "test", name))
  .filter(file => file.endsWith(".test.ts")).sort().map(file => path.join(project, "test", name, file)));
try {
  const result = spawnSync(process.execPath, [
    "--experimental-test-module-mocks", "--import", path.join(project, "test/register-source.mjs"),
    "--test", ...files
  ], { cwd: path.join(root, "cwd"), env, stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
