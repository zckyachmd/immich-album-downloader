import assert from "node:assert/strict";
import { test } from "node:test";
import { promises as fs } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath,pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { build } from "esbuild";
import { DatabaseSync } from "node:sqlite";

const cli=fileURLToPath(new URL("../../dist/main.js",import.meta.url)),KEY="synthetic-resume-key";
const ALBUM="11111111-1111-4111-8111-111111111111";
async function fixture(t){
  const root=await fs.mkdtemp(path.join(await fs.realpath(tmpdir()),"immich-resume-fixture-"));
  const contract=JSON.parse(await fs.readFile(new URL("../contract/fixtures/immich/v2.0.0/responses.json",import.meta.url),"utf8"));
  const requests=[];let failSecond=true;
  const server=createServer((req,res)=>{
    requests.push(req.url);
    const json=data=>{res.setHeader("content-type","application/json");res.end(JSON.stringify(data));};
    if(req.url==="/api/server/version")return json(contract.version);
    if(req.url==="/api/albums")return json(contract.listing);
    if(req.url.startsWith("/api/albums/"+ALBUM))return json(contract.detail);
    if(req.url.includes("/original")){
      if(failSecond&&req.url.includes("000000000002")){res.statusCode=503;res.end();return;}
      res.setHeader("content-type","application/octet-stream");res.setHeader("content-length","4");res.end("test");return;
    }
    res.statusCode=404;res.end();
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(async()=>{server.closeAllConnections?.();await new Promise(resolve=>server.close(resolve));await fs.rm(root,{recursive:true,force:true});});
  const env=Object.fromEntries(Object.entries(process.env).filter(([name])=>!name.startsWith("IMMICH_")&&name!=="DEFAULT_OUTPUT"));
  Object.assign(env,{IMMICH_CONFIG_DIR:path.join(root,"config"),IMMICH_STATE_DIR:path.join(root,"state"),IMMICH_CACHE_DIR:path.join(root,"cache"),IMMICH_API_KEY:KEY,IMMICH_BASE_URL:"http://127.0.0.1:"+server.address().port,IMMICH_ALLOW_INSECURE_HTTP:"true",DEFAULT_OUTPUT:path.join(root,"media"),IMMICH_MAX_RETRIES:"0",IMMICH_CONCURRENCY:"1",CI:"true",NO_COLOR:"1"});
  async function run(args,extra={}){
    const p=spawn(process.execPath,[cli,...args,"--json","--non-interactive"],{cwd:root,env:{...env,...extra},stdio:["ignore","pipe","pipe"]});
    let out="",err="";p.stdout.on("data",c=>out+=c);p.stderr.on("data",c=>err+=c);
    const code=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>{p.kill("SIGKILL");reject(Error("CLI timeout"));},15000);p.once("error",reject);p.once("close",c=>{clearTimeout(timer);resolve(c)});});
    assert.equal(out.trim().split("\n").length,1,err);assert.ok(!out.includes(KEY)&&!err.includes(KEY));return {code,result:JSON.parse(out)};
  }
  return {root,env,contract,requests,run,allowSecond:()=>{failSecond=false;}};
}
const originals=f=>f.requests.filter(url=>url.includes("/original"));
async function hash(file){return createHash("sha256").update(await fs.readFile(file)).digest("hex");}
async function ledger(root){const base=path.join(root,"state","downloads");return path.join(base,(await fs.readdir(base))[0],"transfer-journal.sqlite");}
async function mediaDir(root){const base=path.join(root,"media");return path.join(base,(await fs.readdir(base)).find(name=>name!==".immich-state"));}
test("exact job resume ignores newly added members, refuses changed original identity and wrong scope, persists parent and exact policy",async t=>{
  const f=await fixture(t);
  const partial=await f.run(["download","--album",ALBUM,"--limit-size","1"]);assert.equal(partial.code,5,JSON.stringify(partial.result));
  const parent=partial.result.data.jobId;assert.ok(parent);assert.equal(partial.result.data.failed,1);
  const orig=f.contract.detail.assets[1];
  const n=originals(f).length;
  orig.exifInfo.fileSizeInByte=5;
  const changed=await f.run(["resume",parent]);assert.equal(changed.code,5);assert.equal(changed.result.reasonCode,"RESUME_SOURCE_CHANGED");assert.equal(originals(f).length,n);
  orig.exifInfo.fileSizeInByte=4;
  f.contract.detail.assets.push({...orig,id:"22222222-2222-4222-8222-000000000003",originalFileName:"new.jpg"});
  f.contract.detail.assetCount=3;f.contract.listing[0].assetCount=3;
  f.allowSecond();
  const absent=await f.run(["resume",parent],{IMMICH_API_KEY:"different-synthetic-resume-key"});assert.notEqual(absent.code,0);assert.equal(absent.result.reasonCode,"TRANSFER_JOB_NOT_FOUND");
  const resumed=await f.run(["resume",parent]);assert.equal(resumed.code,0,JSON.stringify(resumed.result));
  assert.equal(resumed.result.data.mode,"resume-job");assert.equal(resumed.result.data.resumedFrom,parent);assert.equal(resumed.result.data.planned,1);assert.equal(resumed.result.data.downloaded,1);
  assert.equal(originals(f).length,n+1);assert.ok(!originals(f).some(url=>url.includes("000000000003")));
  const history=await f.run(["history",resumed.result.data.jobId]);assert.equal(history.result.data.job.resumedFrom,parent);assert.equal(history.result.data.job.limitBytes,1024*1024);
  const before=f.requests.length;
  const noop=await f.run(["resume",resumed.result.data.jobId]);assert.equal(noop.code,0);assert.equal(noop.result.data.planned,0);assert.equal(f.requests.length,before);
});
test("state reset previews and archives exact clean journal only after independent backup; media unchanged and old proof not silently adopted",async t=>{
  const f=await fixture(t);f.allowSecond();
  const initial=await f.run(["download","--album",ALBUM]);assert.equal(initial.code,0,JSON.stringify(initial.result));
  const db=await ledger(f.root),beforeHash=await hash(db),dir=await mediaDir(f.root),files=await fs.readdir(dir);
  const hashes=await Promise.all(files.map(name=>hash(path.join(dir,name))));
  const preview=await f.run(["state","reset"]);assert.equal(preview.code,0);assert.equal(preview.result.data.proofs,2);
  const token=preview.result.data.planHash,backup=path.join(f.root,"reset-backup.sqlite");
  assert.notEqual((await f.run(["state","reset","--apply","--yes","--plan-hash",token])).code,0);
  assert.equal(await hash(db),beforeHash);
  const reset=await f.run(["state","reset","--apply","--yes","--plan-hash",token,"--backup-to",backup]);assert.equal(reset.code,0,JSON.stringify(reset.result));assert.equal(reset.result.data.archiveRetained,true);
  assert.equal(await hash(backup),beforeHash);await assert.rejects(fs.lstat(db),error=>error.code==="ENOENT");
  const archive=(await fs.readdir(path.dirname(db))).find(name=>name.startsWith(".reset-"));assert.ok(archive);assert.equal(await hash(path.join(path.dirname(db),archive,"transfer-journal.sqlite")),beforeHash);
  assert.deepEqual(await Promise.all(files.map(name=>hash(path.join(dir,name)))),hashes);
  assert.equal((await f.run(["verify"])).code,5);
  const n=originals(f).length;const noAdopt=await f.run(["download","--album",ALBUM]);assert.equal(noAdopt.code,5);assert.equal(originals(f).length,n);
  assert.deepEqual(await Promise.all(files.map(name=>hash(path.join(dir,name)))),hashes);
  const restore=await f.run(["state","restore","--from",backup]);assert.equal(restore.code,0,JSON.stringify(restore.result));
  const restored=await f.run(["state","restore","--from",backup,"--apply","--yes","--plan-hash",restore.result.data.planHash,"--pre-backup",path.join(f.root,"after-reset.sqlite")]);assert.equal(restored.code,0,JSON.stringify(restored.result));
  assert.equal((await f.run(["verify"])).code,0);assert.deepEqual(await Promise.all(files.map(name=>hash(path.join(dir,name)))),hashes);
});
test("explicit conflict acknowledgment removes only the global block, never trusts or overwrites the foreign file",async t=>{
  const f=await fixture(t);f.allowSecond();
  const bundle=path.join(f.root,"seed.mjs");
  await build({stdin:{contents:`export {configureStateScope} from "./src/config/runtime";export {acquireDestinationLock} from "./src/lib/destinationLock";export {TransferState,plannedOriginal} from "./src/lib/transferState";export {transferOriginal} from "./src/lib/atomicTransfer";export {albumComponent} from "./src/lib/transferPaths";`,loader:"ts",resolveDir:process.cwd()},bundle:true,platform:"node",target:"node24",format:"esm",outfile:bundle});
  const asset=f.contract.detail.assets[0],albumName=f.contract.detail.albumName;
  const script=`import path from "node:path";import {promises as fs} from "node:fs";import {configureStateScope,acquireDestinationLock,TransferState,plannedOriginal,transferOriginal,albumComponent} from ${JSON.stringify(pathToFileURL(bundle).href)};const config={baseUrl:process.env.IMMICH_BASE_URL,apiKey:process.env.IMMICH_API_KEY,defaultOutput:process.env.DEFAULT_OUTPUT};configureStateScope(config,"ephemeral");const lock=await acquireDestinationLock(config.defaultOutput);const state=await TransferState.open(lock);const name=albumComponent(${JSON.stringify(albumName)},${JSON.stringify(ALBUM)});const item=plannedOriginal(${JSON.stringify(ALBUM)},${JSON.stringify(asset)},name,${JSON.stringify(asset.originalFileName)},4);const job=await state.start([item],{selectedAlbums:1,missing:0,resume:false});const dir=path.join(lock.root,name);await fs.mkdir(dir,{mode:0o700});const hooks=state.hooks(job,item);try{await transferOriginal(async()=>({body:new ReadableStream({start(c){c.enqueue(Buffer.from("test"));c.close()}}),contentLength:4,async close(){}}),path.join(lock.root,item.relative),{timeoutMs:1000,maxRetries:0,destinationRoot:dir,journal:{...hooks,committed:async()=>{throw new Error("synthetic DB failure")}}});}catch{await state.finish(job,"incomplete");}state.close();lock.release();console.log(JSON.stringify({job,file:path.join(lock.root,item.relative)}));`;
  const p=spawn(process.execPath,["--input-type=module","-e",script],{env:f.env,stdio:["ignore","pipe","pipe"]});let out="",err="";p.stdout.on("data",c=>out+=c);p.stderr.on("data",c=>err+=c);assert.equal(await new Promise(resolve=>p.once("exit",resolve)),0,err);
  const seed=JSON.parse(out);await fs.unlink(seed.file);await fs.writeFile(seed.file,"foreign-original");
  const blocked=await f.run(["resume",seed.job]);assert.notEqual(blocked.code,0);assert.equal(blocked.result.reasonCode,"TRANSFER_CONFLICT");assert.equal(originals(f).length,0);
  const conflicts=await f.run(["state","conflicts"]);assert.equal(conflicts.result.data.total,1);
  const id=conflicts.result.data.conflicts[0].id,preview=await f.run(["state","acknowledge-conflict",id]);assert.equal(preview.result.data.stillUnverified,true);
  const ack=await f.run(["state","acknowledge-conflict",id,"--apply","--yes","--plan-hash",preview.result.data.planHash]);assert.equal(ack.code,0,JSON.stringify(ack.result));
  const after=await f.run(["resume",seed.job]);assert.equal(after.code,5);assert.equal(originals(f).length,0);assert.equal(await fs.readFile(seed.file,"utf8"),"foreign-original");
  assert.equal((await f.run(["verify"])).code,5);
  const preserved=path.join(f.root,"preserved-foreign");await fs.rename(seed.file,preserved);
  const resolved=await f.run(["resume",seed.job]);assert.equal(resolved.code,0,JSON.stringify(resolved.result));assert.equal(await fs.readFile(seed.file,"utf8"),"test");assert.equal(await fs.readFile(preserved,"utf8"),"foreign-original");
  assert.equal((await f.run(["verify"])).code,0);
});
test("exact resume of interrupted unstarted item preserves original size filter instead of downloading it",async t=>{
  const f=await fixture(t);
  const bundle=path.join(f.root,"filter-seed.mjs");
  await build({stdin:{contents:`export {configureStateScope} from "./src/config/runtime";export {acquireDestinationLock} from "./src/lib/destinationLock";export {TransferState,plannedOriginal} from "./src/lib/transferState";export {albumComponent} from "./src/lib/transferPaths";`,loader:"ts",resolveDir:process.cwd()},bundle:true,platform:"node",target:"node24",format:"esm",outfile:bundle});
  const asset=f.contract.detail.assets[0],albumName=f.contract.detail.albumName;
  asset.exifInfo.fileSizeInByte=2*1024*1024;
  const script=`import {configureStateScope,acquireDestinationLock,TransferState,plannedOriginal,albumComponent} from ${JSON.stringify(pathToFileURL(bundle).href)};const config={baseUrl:process.env.IMMICH_BASE_URL,apiKey:process.env.IMMICH_API_KEY,defaultOutput:process.env.DEFAULT_OUTPUT};configureStateScope(config,"ephemeral");const lock=await acquireDestinationLock(config.defaultOutput);const state=await TransferState.open(lock);const item=plannedOriginal(${JSON.stringify(ALBUM)},${JSON.stringify(asset)},albumComponent(${JSON.stringify(albumName)},${JSON.stringify(ALBUM)}),${JSON.stringify(asset.originalFileName)},2*1024*1024);const job=await state.start([item],{selectedAlbums:1,missing:0,resume:false,limitBytes:1024*1024});await state.finish(job,"interrupted");state.close();lock.release();console.log(job);`;
  const p=spawn(process.execPath,["--input-type=module","-e",script],{env:f.env,stdio:["ignore","pipe","pipe"]});let job="",err="";p.stdout.on("data",c=>job+=c);p.stderr.on("data",c=>err+=c);assert.equal(await new Promise(resolve=>p.once("exit",resolve)),0,err);
  const resumed=await f.run(["resume",job.trim()]);assert.equal(resumed.code,0,JSON.stringify(resumed.result));assert.equal(resumed.result.data.filtered,1);assert.equal(resumed.result.data.downloaded,0);assert.equal(originals(f).length,0);
});


test("explicit file mode is displayable, persists exact resume, leaves verified originals untouched, and survives backup/reset/restore",{skip:process.platform==="win32"},async t=>{
  const f=await fixture(t),dry=await f.run(["download","--album",ALBUM,"--file-mode","0640","--dry-run"]);
  assert.equal(dry.code,0);assert.equal(dry.result.data.fileMode,"0640");await assert.rejects(fs.lstat(path.join(f.root,"media")),e=>e.code==="ENOENT");
  const before=f.requests.length;for(const mode of ["0777","0666","644","0755"]){const invalid=await f.run(["download","--album",ALBUM,"--file-mode",mode]);assert.notEqual(invalid.code,0);}
  assert.equal(f.requests.length,before);
  const partial=await f.run(["download","--album",ALBUM,"--file-mode","0640"]);assert.equal(partial.code,5);assert.equal(partial.result.data.fileMode,"0640");
  const job=partial.result.data.jobId,dir=await mediaDir(f.root),prior=(await fs.readdir(dir))[0];assert.equal((await fs.stat(path.join(dir,prior))).mode&0o777,0o640);
  assert.notEqual((await f.run(["resume",job,"--file-mode","0644"])).code,0);
  f.allowSecond();const resumed=await f.run(["resume",job]);assert.equal(resumed.code,0);assert.equal(resumed.result.data.fileMode,"0640");
  const files=await fs.readdir(dir);assert.equal(files.length,2);for(const name of files)assert.equal((await fs.stat(path.join(dir,name))).mode&0o777,0o640);
  const unchanged=await f.run(["download","--album",ALBUM,"--file-mode","0644"]);assert.equal(unchanged.code,0);assert.equal(unchanged.result.data.skipped,2);for(const name of files)assert.equal((await fs.stat(path.join(dir,name))).mode&0o777,0o640);
  const status=await f.run(["status","--transfers"]);assert.equal(status.result.data.latestJob.fileMode,"0644");
  const history=await f.run(["history",resumed.result.data.jobId]);assert.equal(history.result.data.job.fileMode,"0640");
  assert.equal((await f.run(["verify"])).code,0);
  const backup=path.join(f.root,"mode-backup.sqlite"),resetBackup=path.join(f.root,"reset-backup.sqlite");
  assert.equal((await f.run(["state","backup","--to",backup])).code,0);
  const preview=await f.run(["state","reset"]);assert.equal(preview.code,0);
  assert.equal((await f.run(["state","reset","--apply","--yes","--plan-hash",preview.result.data.planHash,"--backup-to",resetBackup])).code,0);
  const restore=await f.run(["state","restore","--from",backup]);assert.equal(restore.code,0);
  assert.equal((await f.run(["state","restore","--from",backup,"--apply","--yes","--plan-hash",restore.result.data.planHash])).code,0);
  assert.equal((await f.run(["history",resumed.result.data.jobId])).result.data.job.fileMode,"0640");
  assert.equal((await f.run(["verify"])).code,0);for(const name of files)assert.equal((await fs.stat(path.join(dir,name))).mode&0o777,0o640);
});

test("prior v3 journal remains readable without mutation and upgrades with private default exact resume",{skip:process.platform==="win32"},async t=>{
  const f=await fixture(t),partial=await f.run(["download","--album",ALBUM]);assert.equal(partial.code,5);
  const job=partial.result.data.jobId,dbPath=await ledger(f.root),dir=await mediaDir(f.root),first=(await fs.readdir(dir))[0];
  assert.equal((await fs.stat(path.join(dir,first))).mode&0o777,0o600);
  const db=new DatabaseSync(dbPath);db.exec("UPDATE jobs SET plan_version=3; ALTER TABLE jobs DROP COLUMN file_mode; PRAGMA user_version=3; PRAGMA wal_checkpoint(TRUNCATE)");db.close();
  const oldHash=await hash(dbPath);const history=await f.run(["history",job]);assert.equal(history.code,0);assert.equal(history.result.data.job.fileMode,"0600");assert.equal(await hash(dbPath),oldHash);
  const oldBackup=path.join(f.root,"v3-backup.sqlite");assert.equal((await f.run(["state","backup","--to",oldBackup])).code,0);assert.equal((await f.run(["state","restore","--from",oldBackup])).code,0);assert.equal(await hash(dbPath),oldHash);
  f.allowSecond();const resumed=await f.run(["resume",job]);assert.equal(resumed.code,0);assert.equal(resumed.result.data.fileMode,"0600");
  const upgraded=new DatabaseSync(dbPath,{readOnly:true});assert.equal(upgraded.prepare("PRAGMA user_version").get().user_version,4);assert.equal(upgraded.prepare("SELECT file_mode FROM jobs WHERE id=?").get(job).file_mode,0o600);upgraded.close();
  for(const name of await fs.readdir(dir))assert.equal((await fs.stat(path.join(dir,name))).mode&0o777,0o600);assert.equal((await f.run(["verify"])).code,0);
});
