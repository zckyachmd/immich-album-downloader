import assert from "node:assert/strict";
import { test } from "node:test";
import { promises as fs } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { build } from "esbuild";

const cli=fileURLToPath(new URL("../../dist/main.js",import.meta.url));
const KEY="fixture-journal-read-key", ALBUM="11111111-1111-4111-8111-111111111111";
const BASE="https://synthetic.invalid";
async function rootFor(t){
  const root=await fs.mkdtemp(path.join(await fs.realpath(tmpdir()),"immich-readonly-test-"));
  t.after(async()=>await fs.rm(root,{recursive:true,force:true}));
  return root;
}
function envFor(root,base=BASE,key=KEY){
  const env=Object.fromEntries(Object.entries(process.env).filter(([name])=>!name.startsWith("IMMICH_")&&name!=="DEFAULT_OUTPUT"));
  return {...env,IMMICH_CONFIG_DIR:path.join(root,"config"),IMMICH_STATE_DIR:path.join(root,"state"),IMMICH_CACHE_DIR:path.join(root,"cache"),IMMICH_API_KEY:key,IMMICH_BASE_URL:base,IMMICH_ALLOW_INSECURE_HTTP:"true",DEFAULT_OUTPUT:path.join(root,"media"),IMMICH_MAX_RETRIES:"0",IMMICH_CONCURRENCY:"1",CI:"true",NO_COLOR:"1"};
}
async function run(root,args,env=envFor(root)){
  const child=spawn(process.execPath,[cli,...args,"--json","--non-interactive"],{cwd:root,env,stdio:["ignore","pipe","pipe"]});
  let out="",err="";child.stdout.on("data",v=>out+=v);child.stderr.on("data",v=>err+=v);
  const code=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{child.kill("SIGKILL");reject(Error("CLI timeout"));},10000);
    child.once("error",reject);child.once("close",code=>{clearTimeout(timer);resolve(code)});
  });
  assert.equal(out.trim().split("\n").length,1,err);assert.ok(!out.includes(KEY)&&!err.includes(KEY));
  return {code,result:JSON.parse(out)};
}
async function snapshot(dir){
  const result={};
  async function visit(p,relative){
    let items;try{items=await fs.readdir(p,{withFileTypes:true});}catch(error){if(error.code==="ENOENT")return;throw error}
    for(const item of items){
      const q=path.join(p,item.name),r=path.join(relative,item.name);
      const stat=await fs.lstat(q);
      if(item.isDirectory()){result[r]={directory:true,mode:stat.mode&0o777};await visit(q,r)}
      else if(item.isSymbolicLink()){result[r]={link:await fs.readlink(q)}}
      else {result[r]={sha:createHash("sha256").update(await fs.readFile(q)).digest("hex"),inode:stat.ino,mode:stat.mode&0o777}}
    }
  }await visit(dir,"");return result;
}
test("empty scope reads are side-effect free and verify never reports an empty proof as valid",async t=>{
  const root=await rootFor(t);
  assert.equal((await run(root,["status","--transfers"])).result.data.state,"empty");
  assert.equal((await run(root,["history"])).result.data.total,0);
  const result=await run(root,["verify"]);assert.equal(result.code,5);assert.equal(result.result.data.state,"no-proofs");
  assert.deepEqual(await fs.readdir(root),[]);
});
test("actual download then history pagination and local verification have no network calls or ledger writes; changed/missing/unsafe explicit",async t=>{
  const root=await rootFor(t),fixture=JSON.parse(await fs.readFile(new URL("../contract/fixtures/immich/v2.0.0/responses.json",import.meta.url),"utf8"));
  let requests=0;
  const server=createServer((req,res)=>{
    requests++;
    const json=data=>{res.setHeader("content-type","application/json");res.end(JSON.stringify(data))};
    if(req.url==="/api/server/version")return json(fixture.version);
    if(req.url==="/api/albums")return json(fixture.listing);
    if(req.url.startsWith("/api/albums/"+ALBUM))return json(fixture.detail);
    if(req.url.includes("/original")){res.setHeader("content-type","application/octet-stream");res.setHeader("content-length","4");res.end("test");return;}
    res.statusCode=404;res.end();
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(async()=>{server.closeAllConnections?.();await new Promise(resolve=>server.close(resolve));});
  const env=envFor(root,"http://127.0.0.1:"+server.address().port);
  const downloaded=await run(root,["download","--album",ALBUM],env);assert.equal(downloaded.code,0,JSON.stringify(downloaded.result));
  const n=requests, before=await snapshot(root);
  const status=await run(root,["status","--transfers"],env);assert.equal(status.code,0);assert.equal(status.result.data.proofs.localOnly,2);assert.equal(status.result.data.latestJob.status,"complete");assert.equal(status.result.data.pendingWal,false);
  const job=status.result.data.latestJob.id;
  const listing=await run(root,["history","--limit","1"],env);assert.equal(listing.result.data.jobs[0].id,job);
  const detail=await run(root,["history",job,"--limit","1","--offset","1"],env);assert.equal(detail.result.data.total,2);assert.equal(detail.result.data.items.length,1);
  assert.equal((await run(root,["history","--limit","101"],env)).code,2);
  assert.equal((await run(root,["history","12345678-1234-4123-8123-123456789abc"],env)).result.reasonCode,"TRANSFER_JOB_NOT_FOUND");
  const verified=await run(root,["verify","--album",ALBUM],env);assert.equal(verified.code,0,JSON.stringify(verified.result));assert.equal(verified.result.data.verifiedLocal,2);assert.equal(verified.result.data.historicalRemoteVerified,0);
  const other=await run(root,["status","--transfers"],{...env,IMMICH_API_KEY:"different-synthetic-key"});assert.equal(other.result.data.state,"empty");
  assert.equal(requests,n);assert.deepEqual(await snapshot(root),before);
  const media=path.join(root,"media"), album=path.join(media,(await fs.readdir(media)).find(x=>x!==".immich-state"));
  const files=await fs.readdir(album);await fs.writeFile(path.join(album,files[0]),"changed");await fs.unlink(path.join(album,files[1]));
  const damagedBefore=await snapshot(root),bad=await run(root,["verify"],env);
  assert.equal(bad.code,5);assert.equal(bad.result.reasonCode,"INTEGRITY_ERROR");assert.equal(bad.result.data.changed,1);assert.equal(bad.result.data.missing,1);assert.equal(bad.result.data.verifiedLocal,0);
  assert.deepEqual(await snapshot(root),damagedBefore);assert.equal(requests,n);
  const outside=path.join(root,"outside");await fs.writeFile(outside,"test");await fs.symlink(outside,path.join(album,files[1]));
  const unsafe=await run(root,["verify"],env);assert.equal(unsafe.code,5);assert.equal(unsafe.result.data.unsafe,1);assert.equal(await fs.readFile(outside,"utf8"),"test");
});
test("interrupted WAL history is truthful without touching DB, WAL, SHM or recovering/publishing files",async t=>{
  const root=await rootFor(t),env=envFor(root);
  const bundle=path.join(root,"seed.mjs");
  await build({stdin:{contents:`export {configureStateScope} from "./src/config/runtime";export {acquireDestinationLock} from "./src/lib/destinationLock";export {TransferState,plannedOriginal} from "./src/lib/transferState";`,loader:"ts",resolveDir:process.cwd()},bundle:true,platform:"node",target:"node24",format:"esm",outfile:bundle});
  const script=`import {configureStateScope,acquireDestinationLock,TransferState,plannedOriginal} from ${JSON.stringify(pathToFileURL(bundle).href)};const config={baseUrl:process.env.IMMICH_BASE_URL,apiKey:process.env.IMMICH_API_KEY,defaultOutput:process.env.DEFAULT_OUTPUT};configureStateScope(config,"ephemeral");const lock=await acquireDestinationLock(config.defaultOutput);const state=await TransferState.open(lock);await state.start([plannedOriginal("${ALBUM}",{id:"asset"},"Album","file.jpg")],{selectedAlbums:1,missing:0,resume:false});process.kill(process.pid,"SIGKILL");`;
  const p=spawn(process.execPath,["--input-type=module","-e",script],{env,stdio:["ignore","ignore","pipe"]});
  let errors="";p.stderr.on("data",c=>errors+=c);
  const signal=await new Promise((resolve,reject)=>{p.once("error",reject);p.once("exit",(_,signal)=>resolve(signal));});
  assert.equal(signal,"SIGKILL",errors);
  const before=await snapshot(root);
  assert.ok(Object.keys(before).some(p=>p.endsWith("transfer-journal.sqlite-wal")));
  const status=await run(root,["status","--transfers"],env);assert.equal(status.code,0,JSON.stringify(status.result));assert.equal(status.result.data.pendingWal,true);assert.equal(status.result.data.latestJob.status,"interrupted-pending-recovery");assert.equal(status.result.data.unresolvedItems,1);
  const history=await run(root,["history"],env);assert.equal(history.result.data.jobs.length,1);assert.equal(history.result.data.jobs[0].items.planned,1);
  const verify=await run(root,["verify"],env);assert.equal(verify.code,5);assert.equal(verify.result.data.unresolvedItems,1);
  assert.deepEqual(await snapshot(root),before);
});
test("active writer blocks read-only scope queries within lock budget; old scoped legacy ledger is only identified, never read or migrated",async t=>{
  const root=await rootFor(t),env=envFor(root);
  const bundle=path.join(root,"holder.mjs");
  await build({stdin:{contents:`export {configureStateScope,runtimeStateDirectory} from "./src/config/runtime";export {acquireDestinationLock} from "./src/lib/destinationLock";export {TransferState,plannedOriginal} from "./src/lib/transferState";`,loader:"ts",resolveDir:process.cwd()},bundle:true,platform:"node",target:"node24",format:"esm",outfile:bundle});
  const script=`import {promises as fs} from "node:fs";import path from "node:path";import {configureStateScope,runtimeStateDirectory,acquireDestinationLock,TransferState,plannedOriginal} from ${JSON.stringify(pathToFileURL(bundle).href)};const config={baseUrl:process.env.IMMICH_BASE_URL,apiKey:process.env.IMMICH_API_KEY,defaultOutput:process.env.DEFAULT_OUTPUT};configureStateScope(config,"ephemeral");const dir=runtimeStateDirectory();await fs.mkdir(dir,{recursive:true,mode:0o700});await fs.writeFile(path.join(dir,"downloads.db"),"legacy-unmigrated-fixture",{mode:0o600});if(process.argv[1]==="legacy")process.exit(0);const lock=await acquireDestinationLock(config.defaultOutput);const state=await TransferState.open(lock);await state.start([plannedOriginal("${ALBUM}",{id:"asset"},"Album","file.jpg")],{selectedAlbums:1,missing:0,resume:false});console.log("READY");process.on("SIGTERM",()=>{state.close();lock.release();process.exit(0)});setInterval(()=>{},1000);`;
  const launch=mode=>spawn(process.execPath,["--input-type=module","-e",script,mode],{env,stdio:["ignore","pipe","pipe"]});
  const legacy=launch("legacy");assert.equal(await new Promise(resolve=>legacy.once("exit",resolve)),0);
  const before=await snapshot(root);
  const status=await run(root,["status","--transfers"],env);assert.equal(status.result.data.state,"legacy-unmigrated");assert.equal(status.result.data.legacyLedgerPresent,true);
  const verification=await run(root,["verify"],env);assert.equal(verification.code,5);assert.equal(verification.result.data.legacyLedgerPresent,true);
  assert.deepEqual(await snapshot(root),before);
  const holder=launch("active");
  try{
    await new Promise((resolve,reject)=>{let output="",err="";holder.stdout.on("data",c=>{output+=c;if(output.includes("READY"))resolve()});holder.stderr.on("data",c=>err+=c);holder.once("exit",code=>reject(Error("holder exited "+code+err)));holder.once("error",reject);setTimeout(()=>reject(Error("holder timeout")),5000).unref()});
    const start=performance.now(),busy=await run(root,["status","--transfers"],env);
    assert.notEqual(busy.code,0);assert.equal(busy.result.reasonCode,"DESTINATION_BUSY");assert.ok(performance.now()-start<3500);
  }finally{
    if(holder.exitCode===null&&!holder.signalCode){const exited=new Promise(resolve=>holder.once("exit",resolve));holder.kill("SIGTERM");await exited;}
  }
});
