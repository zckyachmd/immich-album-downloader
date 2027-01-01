import assert from "node:assert/strict";
import { test } from "node:test";
import { promises as fs } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath,pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";

const cli=fileURLToPath(new URL("../../dist/main.js",import.meta.url)),KEY="synthetic-maintenance-key";
const ALBUM="11111111-1111-4111-8111-111111111111",ASSET="22222222-2222-4222-8222-222222222222",ASSET2="33333333-3333-4333-8333-333333333333";
async function rootFor(t){
  const root=await fs.mkdtemp(path.join(await fs.realpath(tmpdir()),"immich-maintenance-"));
  t.after(async()=>await fs.rm(root,{recursive:true,force:true}));
  return root;
}
function envFor(root){
  const env=Object.fromEntries(Object.entries(process.env).filter(([name])=>!name.startsWith("IMMICH_")&&name!=="DEFAULT_OUTPUT"));
  return {...env,IMMICH_CONFIG_DIR:path.join(root,"config"),IMMICH_STATE_DIR:path.join(root,"state"),IMMICH_CACHE_DIR:path.join(root,"cache"),IMMICH_API_KEY:KEY,IMMICH_BASE_URL:"https://synthetic.invalid",DEFAULT_OUTPUT:path.join(root,"media"),CI:"true",NO_COLOR:"1"};
}
async function invoke(root,args,extra={}){
  const processChild=spawn(process.execPath,[cli,...args,"--json","--non-interactive"],{cwd:root,env:{...envFor(root),...extra},stdio:["ignore","pipe","pipe"]});
  let out="",err="";processChild.stdout.on("data",c=>out+=c);processChild.stderr.on("data",c=>err+=c);
  const code=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{processChild.kill("SIGKILL");reject(Error("CLI timeout"));},12000);
    processChild.once("error",reject);processChild.once("close",c=>{clearTimeout(timer);resolve(c)});
  });
  assert.equal(out.trim().split("\n").length,1,err);assert.ok(!out.includes(KEY)&&!err.includes(KEY));return {code,result:JSON.parse(out)};
}
async function legacy(file,pk="asset_id",rows=[[ALBUM,ASSET,"downloaded"]]){
  const db=new DatabaseSync(file);
  db.exec(`CREATE TABLE downloads(asset_id TEXT NOT NULL,album_id TEXT NOT NULL,status TEXT NOT NULL,checksum TEXT,target_dir TEXT,downloaded_at DATETIME,error_message TEXT,PRIMARY KEY(${pk}));`);
  const stmt=db.prepare("INSERT INTO downloads VALUES(?,?,?,?,?,?,?)");
  for(const [album,asset,status] of rows)stmt.run(asset,album,status,"opaque-checksum-marker","untrusted-path-marker","2026-12-31 12:00:00","secret-error-marker");
  db.close();await fs.chmod(file,0o600);
}
async function hash(file){return createHash("sha256").update(await fs.readFile(file)).digest("hex");}
async function journal(root){const dir=path.join(root,"state","downloads");return path.join(dir,(await fs.readdir(dir))[0],"transfer-journal.sqlite");}
async function importLegacy(root,file){
  const preview=await invoke(root,["state","migrate","--from",file]);
  assert.equal(preview.code,0,JSON.stringify(preview.result));
  const result=await invoke(root,["state","migrate","--from",file,"--apply","--yes","--plan-hash",preview.result.data.planHash]);
  assert.equal(result.code,0,JSON.stringify(result.result));return result.result.data;
}
function inspect(file,query){
  const db=new DatabaseSync(pathToFileURL(file).href+"?immutable=1",{readOnly:true});
  try{return db.prepare(query).all();}finally{db.close();}
}
test("explicit legacy preview/apply supports both historical PK shapes, no adoption or source changes",async t=>{
  const root=await rootFor(t),old=path.join(root,"old.sqlite"),other=path.join(root,"other.sqlite");
  await legacy(old);await legacy(other,"asset_id,album_id",[[ALBUM,ASSET2,"failed"]]);
  const before=await hash(old);
  const preview=await invoke(root,["state","migrate","--from",old]);
  assert.equal(preview.code,0,JSON.stringify(preview.result));assert.equal(preview.result.data.state,"preview");assert.equal(preview.result.data.verification,"unverified-legacy");
  assert.deepEqual((await fs.readdir(root)).sort(),["old.sqlite","other.sqlite"]);
  assert.notEqual((await invoke(root,["state","migrate","--from",old,"--apply","--yes","--plan-hash","bad"])).code,0);
  assert.deepEqual((await fs.readdir(root)).sort(),["old.sqlite","other.sqlite"]);
  const accepted=await invoke(root,["state","migrate","--from",old,"--apply","--yes","--plan-hash",preview.result.data.planHash]);
  assert.equal(accepted.code,0,JSON.stringify(accepted.result));assert.equal(accepted.result.data.imported,1);assert.equal(await hash(old),before);
  const repeated=await invoke(root,["state","migrate","--from",old,"--apply","--yes","--plan-hash",preview.result.data.planHash]);assert.equal(repeated.result.data.alreadyImported,true);
  await importLegacy(root,other);
  const status=await invoke(root,["status","--transfers"]);assert.equal(status.result.data.importedLegacyRecords,2);assert.equal(status.result.data.proofs.localOnly,0);
  const report=await invoke(root,["verify"]);assert.equal(report.code,5);assert.equal(report.result.data.importedLegacyRecords,2);assert.equal(report.result.data.total,0);
  const imports=await invoke(root,["state","imports"]);assert.equal(imports.result.data.total,2);
  const details=await invoke(root,["state","imports",imports.result.data.imports[0].sourceHash]);assert.equal(details.result.data.records.length,1);
  assert.doesNotMatch(JSON.stringify(details.result),/opaque-checksum-marker|untrusted-path-marker|secret-error-marker/);
  const file=await journal(root);assert.equal(inspect(file,"SELECT COUNT(*) n FROM proofs")[0].n,0);
  assert.deepEqual(await fs.readdir(path.join(root,"media")),[".immich-state"]);
});

test("changed preview, unknown/corrupt schema, symlink and pending legacy sidecars fail without writes",async t=>{
  const root=await rootFor(t),old=path.join(root,"old.sqlite");await legacy(old);
  const preview=await invoke(root,["state","migrate","--from",old]);assert.equal(preview.code,0);
  const edit=new DatabaseSync(old);edit.prepare("UPDATE downloads SET status='failed'").run();edit.close();
  const rejected=await invoke(root,["state","migrate","--from",old,"--apply","--yes","--plan-hash",preview.result.data.planHash]);assert.notEqual(rejected.code,0);
  await fs.writeFile(old+"-wal","synthetic-sidecar",{mode:0o600});
  assert.equal((await invoke(root,["state","migrate","--from",old])).result.reasonCode,"STATE_SIDECAR_PRESENT");
  await fs.unlink(old+"-wal");
  const linked=path.join(root,"linked.sqlite");await fs.symlink(old,linked);
  assert.notEqual((await invoke(root,["state","migrate","--from",linked])).code,0);
  const wrong=path.join(root,"unrecognized.sqlite");const db=new DatabaseSync(wrong);db.exec("CREATE TABLE arbitrary(value TEXT)");db.close();await fs.chmod(wrong,0o600);
  assert.notEqual((await invoke(root,["state","migrate","--from",wrong])).code,0);
  await assert.rejects(fs.lstat(path.join(root,"state")),e=>e.code==="ENOENT");
  await assert.rejects(fs.lstat(path.join(root,"media")),e=>e.code==="ENOENT");
});

test("native SQLite backup is verified/no-clobber; restore requires exact scope, exact preview and independent pre-backup; no media mutation",async t=>{
  const root=await rootFor(t),old=path.join(root,"old.sqlite"),other=path.join(root,"other.sqlite");
  await legacy(old);await legacy(other,"asset_id,album_id",[[ALBUM,ASSET2,"failed"]]);
  await importLegacy(root,old);
  const backup=path.join(root,"backup.sqlite"),pre=path.join(root,"pre.sqlite");
  const saved=await invoke(root,["state","backup","--to",backup]);assert.equal(saved.code,0,JSON.stringify(saved.result));assert.equal(saved.result.data.verified,true);
  assert.equal(inspect(backup,"SELECT COUNT(*) n FROM legacy_records")[0].n,1);
  const oldHash=await hash(backup);assert.notEqual((await invoke(root,["state","backup","--to",backup])).code,0);assert.equal(await hash(backup),oldHash);
  await importLegacy(root,other);
  const ledger=await journal(root), currentHash=await hash(ledger);
  const reserved=await invoke(root,["state","backup","--to",ledger+"-wal"]);
  assert.notEqual(reserved.code,0);await assert.rejects(fs.lstat(ledger+"-wal"),e=>e.code==="ENOENT");
  const tampered=path.join(root,"tampered.sqlite");await fs.copyFile(backup,tampered);const invalid=new DatabaseSync(tampered);
  invalid.exec("CREATE TRIGGER unwanted AFTER INSERT ON jobs BEGIN SELECT 1; END");invalid.close();await fs.chmod(tampered,0o600);
  assert.equal((await invoke(root,["state","restore","--from",tampered])).result.reasonCode,"STATE_UNSAFE");
  const preview=await invoke(root,["state","restore","--from",backup]);assert.equal(preview.code,0,JSON.stringify(preview.result));assert.equal(preview.result.data.replacesExisting,true);
  let token=preview.result.data.planHash;
  assert.notEqual((await invoke(root,["state","restore","--from",backup,"--apply","--yes","--plan-hash",token])).code,0);
  assert.notEqual((await invoke(root,["state","restore","--from",backup,"--apply","--yes","--plan-hash",token,"--pre-backup",backup])).code,0);
  const wrong=await invoke(root,["state","restore","--from",backup],{IMMICH_API_KEY:"different-synthetic-key"});assert.equal(wrong.result.reasonCode,"STATE_SCOPE_MISMATCH");
  assert.equal(await hash(ledger),currentHash);
  const changedSource=path.join(root,"third.sqlite");
  await legacy(changedSource,"asset_id,album_id",[[ALBUM,ASSET,"skip"]]);await importLegacy(root,changedSource);
  const afterChangeHash=await hash(ledger),stale=await invoke(root,["state","restore","--from",backup,"--apply","--yes","--plan-hash",token,"--pre-backup",pre]);
  assert.notEqual(stale.code,0);assert.equal(await hash(ledger),afterChangeHash);await assert.rejects(fs.lstat(pre),e=>e.code==="ENOENT");
  token=(await invoke(root,["state","restore","--from",backup])).result.data.planHash;
  const restored=await invoke(root,["state","restore","--from",backup,"--apply","--yes","--plan-hash",token,"--pre-backup",pre]);assert.equal(restored.code,0,JSON.stringify(restored.result));
  assert.equal(restored.result.data.preBackup.verified,true);
  assert.equal(inspect(ledger,"SELECT COUNT(*) n FROM legacy_records")[0].n,1);
  assert.equal(inspect(pre,"SELECT COUNT(*) n FROM legacy_records")[0].n,3);
  assert.equal(await hash(backup),oldHash);
  assert.deepEqual(await fs.readdir(path.join(root,"media")),[".immich-state"]);
  // Restore an intentionally missing synthetic journal into its exact established destination.
  await fs.unlink(ledger);
  const freshPlan=await invoke(root,["state","restore","--from",backup]);assert.equal(freshPlan.code,0);assert.equal(freshPlan.result.data.replacesExisting,false);
  const fresh=await invoke(root,["state","restore","--from",backup,"--apply","--yes","--plan-hash",freshPlan.result.data.planHash]);assert.equal(fresh.code,0,JSON.stringify(fresh.result));
  assert.equal(inspect(ledger,"SELECT COUNT(*) n FROM legacy_records")[0].n,1);
});

test("pending crash WAL can be consistently backed up without touching original SQLite files; restore refuses to replace pending state",async t=>{
  const root=await rootFor(t),env=envFor(root),bundle=path.join(root,"seed.mjs");
  await build({stdin:{contents:`export {configureStateScope} from "./src/config/runtime";export {acquireDestinationLock} from "./src/lib/destinationLock";export {TransferState,plannedOriginal} from "./src/lib/transferState";`,loader:"ts",resolveDir:process.cwd()},bundle:true,platform:"node",target:"node24",format:"esm",outfile:bundle});
  const script=`import {configureStateScope,acquireDestinationLock,TransferState,plannedOriginal} from ${JSON.stringify(pathToFileURL(bundle).href)};const config={baseUrl:process.env.IMMICH_BASE_URL,apiKey:process.env.IMMICH_API_KEY,defaultOutput:process.env.DEFAULT_OUTPUT};configureStateScope(config,"ephemeral");const lock=await acquireDestinationLock(config.defaultOutput);const state=await TransferState.open(lock);await state.start([plannedOriginal("${ALBUM}",{id:"asset"},"Album","file.jpg")],{selectedAlbums:1,missing:0,resume:false});process.kill(process.pid,"SIGKILL");`;
  const p=spawn(process.execPath,["--input-type=module","-e",script],{env,stdio:["ignore","ignore","pipe"]});
  let errors="";p.stderr.on("data",c=>errors+=c);
  assert.equal(await new Promise(resolve=>p.once("exit",(_,signal)=>resolve(signal))),"SIGKILL",errors);
  const ledger=await journal(root),files=[ledger,ledger+"-wal",ledger+"-shm"],before=await Promise.all(files.map(hash));
  const backup=path.join(root,"pending-backup.sqlite");
  const saved=await invoke(root,["state","backup","--to",backup]);assert.equal(saved.code,0,JSON.stringify(saved.result));
  assert.equal(inspect(backup,"SELECT COUNT(*) n FROM jobs")[0].n,1);
  assert.deepEqual(await Promise.all(files.map(hash)),before);
  const denied=await invoke(root,["state","restore","--from",backup]);assert.equal(denied.result.reasonCode,"STATE_SIDECAR_PRESENT");
  assert.deepEqual(await Promise.all(files.map(hash)),before);
});
