import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

test("Node SQLite driver uses isolated credential/destination state and no implicit old database", t => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "immich-db-scope-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = `
    import { configureStateScope, runtimeStateDirectory } from "./src/config/runtime";
    const cfg = { apiKey: process.argv[2], baseUrl: process.argv[5] || "https://fixture.example.test", defaultOutput: process.argv[3], sslVerify: true, concurrency: 1, maxRetries: 0, downloadTimeout: 5000 };
    configureStateScope(cfg, process.argv[6] || "test-profile");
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
  const run = (key, output, action = "read", base = "https://fixture.example.test", profile = "test-profile") => {
    const r = spawnSync(process.execPath, [script, key, output, action, base, profile], { cwd: dir, env, encoding: "utf8", timeout: 10000 });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!r.stdout.includes(key) && !r.stderr.includes(key));
    return JSON.parse(r.stdout);
  };
  const first = run("synthetic-secret-a", firstOutput, "write");
  assert.equal(first.found, true);
  assert.equal(first.switched, false);
  assert.ok(first.state.startsWith(path.join(dir, "state", "downloads")));
  assert.match(path.basename(first.state), /^v2-[a-f0-9]{64}$/);
  const same = run("synthetic-secret-a", firstOutput); assert.equal(same.found, true); assert.equal(same.state, first.state);
  const differentKey = run("synthetic-secret-b", firstOutput);
  const differentOutput = run("synthetic-secret-a", secondOutput);
  assert.equal(differentKey.found, false);
  assert.equal(differentOutput.found, false);
  assert.notEqual(differentKey.state, first.state);
  assert.notEqual(differentOutput.state, first.state);
  assert.notEqual(run("synthetic-secret-a",firstOutput,"read","https://other.example.test").state,first.state);
  assert.notEqual(run("synthetic-secret-a",firstOutput,"read","https://fixture.example.test","other-profile").state,first.state);
  assert.equal(fs.existsSync(path.join(dir, "data", "downloads.db")), false);
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(first.state, "downloads.db")).mode & 0o777, 0o600);
});


test("matching unversioned candidate journal is preserved and blocks new scope, unrelated and v1 history do not", t=>{
  const dir=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),"immich-scope-upgrade-"));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const state=path.join(dir,"state"), downloads=path.join(state,"downloads"), output=path.join(dir,"old-media"), other=path.join(dir,"new-media");
  fs.mkdirSync(downloads,{recursive:true,mode:0o700});fs.mkdirSync(output,{mode:0o700});
  const oldId="a".repeat(64),oldDir=path.join(downloads,oldId);fs.mkdirSync(oldDir,{mode:0o700});
  const file=path.join(oldDir,"transfer-journal.sqlite");const db=new DatabaseSync(file);db.exec("PRAGMA application_id=1229802033; PRAGMA user_version=3; CREATE TABLE scope(id INTEGER PRIMARY KEY, root TEXT, scope_id TEXT)");db.prepare("INSERT INTO scope VALUES(1,?,?)").run(output,oldId);db.close();fs.chmodSync(file,0o600);
  const legacyDir=path.join(downloads,"b".repeat(64));fs.mkdirSync(legacyDir,{mode:0o700});fs.writeFileSync(path.join(legacyDir,"downloads.db"),"legacy-history",{mode:0o600});
  const before=fs.readFileSync(file);const hash=x=>createHash("sha256").update(x).digest("hex");
  const cli=fileURLToPath(new URL("../../dist/main.js",import.meta.url));const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith("IMMICH_")&&k!=="DEFAULT_OUTPUT"));Object.assign(env,{IMMICH_CONFIG_DIR:path.join(dir,"config"),IMMICH_STATE_DIR:state,IMMICH_CACHE_DIR:path.join(dir,"cache"),IMMICH_API_KEY:"synthetic-scope-key",CI:"true",NO_COLOR:"1"});
  const run=out=>{const start=Date.now();const r=spawnSync(process.execPath,[cli,"status","--transfers","--ephemeral","--base-url","https://fixture.example.test","--output",out,"--json","--non-interactive"],{cwd:dir,env,encoding:"utf8",timeout:10000});assert.ok(Date.now()-start<10000);assert.ok(!r.stdout.includes(env.IMMICH_API_KEY)&&!r.stderr.includes(env.IMMICH_API_KEY));return{exit:r.status,data:JSON.parse(r.stdout)}};
  const blocked=run(output);assert.equal(blocked.exit,5);assert.equal(blocked.data.reasonCode,"STATE_SCOPE_UPGRADE_REQUIRED");assert.match(blocked.data.message,/preserved unchanged/i);
  assert.deepEqual(fs.readdirSync(downloads).sort(),[oldId,"b".repeat(64)].sort());assert.deepEqual(fs.readdirSync(output),[]);assert.equal(hash(fs.readFileSync(file)),hash(before));assert.equal(fs.readdirSync(oldDir).length,1);
  const fresh=run(other);assert.equal(fresh.exit,0);assert.equal(fresh.data.data.state,"empty");assert.equal(fs.existsSync(other),false);assert.equal(hash(fs.readFileSync(file)),hash(before));
});
