import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createServer } from "node:http";

const cli = fileURLToPath(new URL("../../dist/main.js", import.meta.url));
const key = "synthetic-api-key-for-local-fixture-only";
const wrongKey = "synthetic-denied-api-key";

async function run(root, args, { env: extra = {}, stdin = "" } = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("IMMICH_") && name !== "DEFAULT_OUTPUT" && name !== "VERBOSE"));
  Object.assign(env, {
    IMMICH_CONFIG_DIR: path.join(root, "config"),
    IMMICH_STATE_DIR: path.join(root, "state"),
    IMMICH_CACHE_DIR: path.join(root, "cache"),
    CI: "true", NO_COLOR: "1", ...extra,
  });
  const child = spawn(process.execPath, [cli, ...args], { cwd: root, env, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
  child.stdout.on("data", chunk => { stdout += chunk; }); child.stderr.on("data", chunk => { stderr += chunk; });
  child.stdin.end(stdin);
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(Error("CLI command timed out")); }, 20000);
    timer.unref(); child.once("close", () => clearTimeout(timer));
  });
  assert.ok(!stdout.includes(key) && !stderr.includes(key));
  assert.ok(!stdout.includes(wrongKey) && !stderr.includes(wrongKey));
  return { code, stdout, stderr, json: () => JSON.parse(stdout) };
}
function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "immich-cli-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("offline help/version and nonTTY startup do not create state", async t => {
  const root = fixture(t);
  for (const args of [["--help"], ["--version"], []]) {
    const res = await run(root, args);
    assert.equal(res.code, 0);
    assert.ok(res.stdout.trim().length);
    assert.deepEqual(fs.readdirSync(root), []);
  }
  // Invalid configured directories cannot break offline help.
  assert.equal((await run(root, ["--help"], { env: { IMMICH_CONFIG_DIR: "relative" } })).code, 0);
});

test("profiles are isolated, private, validated and persistent from another invocation", async t => {
  const root = fixture(t);
  const add = await run(root, ["profile", "add", "home", "--base-url", "https://photos.example.test/api/", "--json"]);
  assert.equal(add.code, 0);
  const created = add.json().data;
  assert.equal(created.baseUrl, "https://photos.example.test");
  assert.equal(created.credentialStored, false);
  assert.equal(created.connection, "not-checked");
  const doc = path.join(root, "config", "profiles.json");
  const mode = fs.statSync(doc).mode & 0o777;
  if (process.platform !== "win32") assert.equal(mode, 0o600);
  assert.ok(!fs.readFileSync(doc, "utf8").includes("apiKey"));
  assert.equal((await run(root, ["profile", "add", "home", "--base-url", "https://another.test", "--json"])).code, 2);
  assert.equal((await run(root, ["profile", "add", "unsafe", "--base-url", "https://user:pass@photos.example.test", "--json"])).code, 2);
  const second = await run(root, ["profile", "add", "lab", "--base-url", "https://lab.example.test", "--json"]);
  assert.notEqual(second.json().data.id, created.id);
  await run(root, ["profile", "use", "lab"]);
  assert.equal((await run(root, ["status", "--json"])).json().data.name, "lab");
  assert.equal((await run(root, ["--profile", "home", "status", "--json"])).json().data.name, "home");
});

test("credential validation only against synthetic loopback, private storage, and origin isolation", async t => {
  const root = fixture(t);
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ path: req.url, key: req.headers["x-api-key"] });
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/server/version") { res.end(JSON.stringify({ major: 4, minor: 0, patch: 1, prerelease: null, featureLevel: 1 })); return; }
    if (req.headers["x-api-key"] !== key) { res.statusCode = 401; res.end(JSON.stringify({ error: "Denied" })); return; }
    if (req.url === "/api/server/about") { res.end(JSON.stringify({ version: "v4.0.1" })); return; }
    if (req.url === "/api/albums") { res.end(JSON.stringify([{ id: "eab1d3f6-e1e6-4f09-82aa-25bdadfd8949", albumName: "Synthetic Family", assetCount: 0 }])); return; }
    res.statusCode = 404; res.end("{}");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = "http://127.0.0.1:" + server.address().port;
  const local = { IMMICH_ALLOW_INSECURE_HTTP: "true" };
  await run(root, ["profile", "add", "home", "--base-url", url]);
  assert.equal((await run(root, ["login", "--api-key-stdin", "--save", "--json"], { env: local, stdin: wrongKey })).code, 3);
  const rejected = await run(root, ["status", "--json"]);
  assert.equal(rejected.json().data.credentialStored, false);
  const saved = await run(root, ["login", "--api-key-stdin", "--save", "--json"], { env: local, stdin: key });
  assert.equal(saved.code, 0, saved.stderr);
  const profile = (await run(root, ["status", "--json"])).json().data;
  assert.equal(profile.credentialStored, true);
  const secret = path.join(root, "config", "credentials", profile.id + ".key");
  if (process.platform !== "win32") assert.equal(fs.statSync(secret).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(secret, "utf8"), key + "\n");
  assert.ok(!fs.readFileSync(path.join(root, "config", "profiles.json"), "utf8").includes(key));
  const listed = await run(root, ["albums", "--json"], { env: local });
  assert.equal(listed.code, 0, listed.stderr);
  assert.equal(listed.json().data[0].name, "Synthetic Family");
  const before = requests.length;
  const cross = await run(root, ["albums", "--base-url", "https://other.example.test", "--json"], { env: local });
  assert.equal(cross.code, 2);
  assert.equal(requests.length, before);
  assert.equal((await run(root, ["profile", "edit", "home", "--base-url", "https://other.example.test", "--json"])).code, 2);
  const logout = await run(root, ["logout", "--json"]);
  assert.equal(logout.code, 0);
  assert.equal(fs.existsSync(secret), false);
  assert.equal((await run(root, ["profile", "edit", "home", "--base-url", "https://other.example.test"])).code, 0);
});

test("no argv key, no implicit cwd env, no destructive reset and one JSON error", async t => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, ".env"), "IMMICH_API_KEY=" + key + "\nIMMICH_BASE_URL=https://photos.example.test\n");
  const raw = await run(root, ["--api-key=" + key, "--json"]);
  assert.equal(raw.code, 2); assert.equal(raw.json().status, "error");
  const unknown = await run(root, ["--nonsense=" + key, "--json"]);
  assert.equal(unknown.code, 2); assert.equal(unknown.json().status, "error");
  const missing = await run(root, ["albums", "--json", "--non-interactive"]);
  assert.equal(missing.code, 2);
  await run(root, ["profile", "add", "home", "--base-url", "https://photos.example.test"]);
  const protectedReset = await run(root, ["reset", "all", "--yes", "--json"]);
  assert.equal(protectedReset.code, 2);
  assert.equal((await run(root, ["reset", "config", "--json"])).code, 2);
  const media = path.join(root, "user-media"); fs.mkdirSync(media);
  fs.writeFileSync(path.join(media, "keep.txt"), "untouched");
  assert.equal((await run(root, ["reset", "config", "--yes", "--json"])).code, 0);
  assert.equal(fs.readFileSync(path.join(media, "keep.txt"), "utf8"), "untouched");
  assert.equal(fs.readFileSync(path.join(root, ".env"), "utf8").includes(key), true);
});

test("private key source is explicit, non-TTY never prompts, and no unsafe TLS fallback", async t => {
  const root = fixture(t);
  const setup = await run(root, ["setup", "--non-interactive", "--json"]);
  assert.equal(setup.code, 2);
  const bad = await run(root, ["albums", "--ephemeral", "--base-url", "https://photos.example.test", "--json", "--api-key-stdin"], {
    env: { IMMICH_API_KEY: key }, stdin: key,
  });
  assert.equal(bad.code, 2);
  const insecure = await run(root, ["albums", "--base-url", "http://127.0.0.1:9", "--json"], { env: { IMMICH_API_KEY: key } });
  assert.equal(insecure.code, 2);
  const privateFile = path.join(root, "unsafe.key");
  fs.writeFileSync(privateFile, key, { mode: 0o644 });
  const insecureFile = await run(root, ["albums", "--base-url", "https://photos.example.test", "--json", "--api-key-file", privateFile]);
  assert.equal(insecureFile.code, 2);
  const noTLS = await run(root, ["albums", "--base-url", "https://photos.example.test", "--json"], {
    env: { IMMICH_API_KEY: key, IMMICH_SSL_VERIFY: "false" },
  });
  assert.equal(noTLS.code, 2);
});
