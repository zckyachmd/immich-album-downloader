import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";

const cli = fileURLToPath(new URL("../../dist/main.js", import.meta.url));
const ALBUM = "11111111-1111-4111-8111-111111111111";
const KEY = "synthetic-integration-key";
const tags = ["v1.143.0", "v2.0.0", "v3.0.0", "v3.2.0", "v3.4.1", "v4.0.0", "v4.0.1"];

async function fixture(t, tag, { failSecond = false, malformed = false, unsupported = false, albumVariant } = {}) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "immich-cli-integration-"));
  const contract = JSON.parse(fs.readFileSync(new URL("../contract/fixtures/immich/" + tag + "/responses.json", import.meta.url), "utf8"));
  if (albumVariant === "blank-other") contract.listing.push({ ...contract.listing[0], id: "22222222-2222-4222-8222-222222222222", albumName: "", assetCount: 0 });
  if (albumVariant === "blank-selected") { contract.listing[0].albumName = ""; contract.detail.albumName = ""; }
  if (albumVariant === "control-name") contract.listing[0].albumName = "broken\u0000name";
  if (albumVariant === "wrong-name-type") contract.listing[0].albumName = null;
  if (albumVariant === "duplicate-id") contract.listing.push({ ...contract.listing[0], albumName: "" });
  const requests = [];
  let denySecond = failSecond;
  const server = createServer((req, res) => {
    void (async () => {
      let body = ""; for await (const chunk of req) body += chunk;
      requests.push({ method: req.method, url: req.url, auth: req.headers["x-api-key"] });
      const json = (value, status = 200) => { res.statusCode = status; res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(value)); };
      if (req.url === "/api/server/version") return json(unsupported ? { major: 9, minor: 0, patch: 0 } : contract.version);
      if (req.headers["x-api-key"] !== KEY) return json({ error: "denied" }, 401);
      if (req.url === "/api/albums") return json(contract.listing);
      if (req.url.startsWith("/api/albums/" + ALBUM)) return json(malformed ? { ...contract.detail, assets: undefined } : contract.detail);
      if (req.url === "/api/search/metadata") {
        const payload = JSON.parse(body);
        return json(contract.pages[payload.cursor || Number(payload.page) === 2 ? 1 : 0]);
      }
      if (req.url.startsWith("/api/assets/") && req.url.endsWith("/original")) {
        if (denySecond && req.url.includes("000000000002")) return json({ error: "unavailable" }, 503);
        res.setHeader("Content-Type", "application/octet-stream");
        res.setHeader("Content-Length", "4");
        res.end("test");
        return;
      }
      json({ error: "not found" }, 404);
    })().catch(() => { if (!res.headersSent) res.statusCode = 500; res.end(); });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); fs.rmSync(root, { recursive: true, force: true }); });
  const output = path.join(root, "media");
  async function invoke(args, extraEnv = {}) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("IMMICH_") && name !== "DEFAULT_OUTPUT"));
    Object.assign(env, {
      IMMICH_CONFIG_DIR: path.join(root, "config"), IMMICH_STATE_DIR: path.join(root, "state"), IMMICH_CACHE_DIR: path.join(root, "cache"),
      IMMICH_API_KEY: KEY, IMMICH_BASE_URL: "http://127.0.0.1:" + server.address().port, IMMICH_ALLOW_INSECURE_HTTP: "true",
      DEFAULT_OUTPUT: output, IMMICH_MAX_RETRIES: "0", IMMICH_CONCURRENCY: "1", CI: "true", NO_COLOR: "1", ...extraEnv,
    });
    const child = spawn(process.execPath, [cli, ...args, "--json", "--non-interactive"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8"); child.stdout.on("data", c => stdout += c);
    child.stderr.setEncoding("utf8"); child.stderr.on("data", c => stderr += c);
    const code = await new Promise((resolve, reject) => {
      child.once("error", reject); child.once("close", resolve);
      const timer = setTimeout(() => { child.kill("SIGKILL"); reject(Error("CLI timeout")); }, 20000);
      timer.unref(); child.once("close", () => clearTimeout(timer));
    });
    assert.ok(!stdout.includes(KEY) && !stderr.includes(KEY));
    assert.equal(stdout.trim().split("\n").length, 1, stdout);
    return { code, data: JSON.parse(stdout), stderr };
  }
  return { root, output, requests, invoke, allowSecond: () => { denySecond = false; } };
}

test("built CLI fixture plan across every exact reviewed upstream tag; no media/ledger writes", async t => {
  for (const tag of tags) await t.test(tag, async st => {
    const f = await fixture(st, tag);
    const { code, data } = await f.invoke(["download", "--album", ALBUM, "--dry-run"]);
    assert.equal(code, 0, JSON.stringify(data)); assert.equal(data.status, "success");
    assert.deepEqual([data.data.status, data.data.selectedAlbums, data.data.planned, data.data.downloaded, data.data.failed], ["planned", 1, 2, 0, 0]);
    assert.equal(data.data.completedAlbums, 0);
    assert.equal(fs.existsSync(f.output), false);
    assert.equal(fs.existsSync(path.join(f.root, "state", "downloads")), false);
    assert.ok(f.requests.some(r => r.url === "/api/server/version" && !r.auth));
    assert.ok(f.requests.filter(r => r.url !== "/api/server/version").every(r => r.auth === KEY));
    assert.ok(!f.requests.some(r => r.url.includes("/original")));
  });
});

test("actual atomic transfer partial exit 5, scoped resume and local verification, JSON only", async t => {
  const f = await fixture(t, "v2.0.0", { failSecond: true });
  const partial = await f.invoke(["download", "--album", ALBUM]);
  assert.equal(partial.code, 5, JSON.stringify(partial.data));
  assert.equal(partial.data.reasonCode, "IMMICH_INCOMPLETE");
  assert.deepEqual([partial.data.data.status, partial.data.data.planned, partial.data.data.downloaded, partial.data.data.failed], ["incomplete", 2, 1, 1]);
  const dir = path.join(f.output, fs.readdirSync(f.output).find(name=>name!==".immich-state"));
  assert.equal(fs.readdirSync(dir).length, 1);
  f.allowSecond();
  const resumed = await f.invoke(["download", "--album", ALBUM, "--resume-failed"]);
  assert.equal(resumed.code, 0, JSON.stringify(resumed.data));
  assert.deepEqual([resumed.data.data.status, resumed.data.data.planned, resumed.data.data.downloaded, resumed.data.data.failed], ["complete", 1, 1, 0]);
  assert.equal(fs.readdirSync(dir).length, 2);
  for (const file of fs.readdirSync(dir)) assert.equal(fs.readFileSync(path.join(dir, file), "utf8"), "test");
  const again = await f.invoke(["download", "--album", ALBUM]);
  assert.equal(again.code, 0);
  assert.deepEqual([again.data.data.downloaded, again.data.data.skipped, again.data.data.localVerified], [0, 2, 2]);
  const forced = await f.invoke(["download", "--album", ALBUM, "--force"]);
  assert.equal(forced.code, 5);
  assert.equal(fs.readdirSync(dir).length, 2);
  assert.equal(f.requests.filter(r => r.url.includes("000000000001/original")).length, 1);
});

test("unknown version, malformed enumeration, denied key and conflicting selection never succeed", async t => {
  const unknown = await fixture(t, "v2.0.0", { unsupported: true });
  const unsupported = await unknown.invoke(["download", "--all", "--dry-run"]);
  assert.equal(unsupported.code, 4);
  assert.ok(unknown.requests.every(r => r.url === "/api/server/version" && !r.auth));
  const malformed = await fixture(t, "v2.0.0", { malformed: true });
  assert.equal((await malformed.invoke(["download", "--all"])).code, 5);
  assert.equal(fs.existsSync(malformed.output), false);
  assert.ok(!malformed.requests.some(r => r.url.includes("/original")));
  const denied = await fixture(t, "v2.0.0");
  assert.equal((await denied.invoke(["albums"], { IMMICH_API_KEY: "invalid-synthetic-key" })).code, 3);
  assert.equal((await denied.invoke(["download", "--all", "--album", ALBUM, "--dry-run"])).code, 2);
});

// v4.0.1 uses z.string(), without a minimum length, for AlbumResponseSchema.albumName.
test("valid empty album labels preserve identity; unrelated blank label cannot block selected album", async t => {
  const f = await fixture(t, "v4.0.1", { albumVariant: "blank-other" });
  const listing = await f.invoke(["albums"]);
  assert.equal(listing.code, 0); assert.equal(listing.data.data.length, 2);
  assert.equal(listing.data.data.find(a => a.id === "22222222-2222-4222-8222-222222222222").name, "");
  const dry = await f.invoke(["download", "--album", ALBUM, "--dry-run"]);
  assert.equal(dry.code, 0); assert.equal(dry.data.data.planned, 2); assert.equal(fs.existsSync(f.output), false);
  const selected = await fixture(t, "v4.0.1", { albumVariant: "blank-selected" });
  const download = await selected.invoke(["download", "--album", ALBUM]);
  assert.equal(download.code, 0); assert.equal(download.data.data.downloaded, 2);
  assert.ok(fs.existsSync(path.join(selected.output, "unnamed--" + ALBUM)));
});
test("empty labels do not weaken control-character, type or duplicate-ID rejection", async t => {
  for (const variant of ["control-name", "wrong-name-type", "duplicate-id"]) {
    const f = await fixture(t, "v4.0.1", { albumVariant: variant });
    const listing = await f.invoke(["albums"]);
    assert.equal(listing.code, 5); assert.equal(listing.data.reasonCode, "IMMICH_CONTRACT_ERROR");
  }
});


test("old unreleased journal blocks a transfer before destination coordination or originals", async t=>{
  const f=await fixture(t,"v4.0.1");
  const old="c".repeat(64), oldDir=path.join(f.root,"state","downloads",old);
  fs.mkdirSync(oldDir,{recursive:true,mode:0o700});
  const file=path.join(oldDir,"transfer-journal.sqlite");const db=new DatabaseSync(file);
  db.exec("PRAGMA application_id=1229802033; PRAGMA user_version=3; CREATE TABLE scope(id INTEGER PRIMARY KEY,root TEXT,scope_id TEXT)");db.prepare("INSERT INTO scope VALUES(1,?,?)").run(f.output,old);db.close();fs.chmodSync(file,0o600);
  const hash=()=>createHash("sha256").update(fs.readFileSync(file)).digest("hex"), before=hash();
  const run=await f.invoke(["download","--album",ALBUM]);assert.equal(run.code,5);assert.equal(run.data.reasonCode,"STATE_SCOPE_UPGRADE_REQUIRED");
  assert.equal(fs.existsSync(f.output),false);assert.equal(hash(),before);assert.equal(fs.readdirSync(oldDir).length,1);
  assert.deepEqual(fs.readdirSync(path.dirname(oldDir)),[old]);assert.ok(!f.requests.some(r=>r.url.includes("/original")));
});
