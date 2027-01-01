import assert from "node:assert/strict";
import { test, before, after } from "node:test";
import { promises as fs } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { build } from "esbuild";

let fixture,bundle;
const sample=Buffer.from("synthetic-original");
const digest=createHash("sha256").update(sample).digest("hex");
before(async()=>{
  fixture=await fs.mkdtemp(path.join(await fs.realpath(tmpdir()),"immich-journal-crash-"));
  bundle=path.join(fixture,"module.mjs");
  await build({ stdin:{contents:`
    export {configureStateScope} from './src/config/runtime';
    export {TransferState,plannedOriginal} from './src/lib/transferState';
    export {acquireDestinationLock} from './src/lib/destinationLock';
    export {transferOriginal} from './src/lib/atomicTransfer';
  `,resolveDir:process.cwd(),loader:"ts"},bundle:true,platform:"node",target:"node24",format:"esm",outfile:bundle });
});
after(async()=>{if(fixture)await fs.rm(fixture,{recursive:true,force:true});});

async function child(root, mode, two=false, fileMode=0o600) {
  const output=path.join(root,"media"), state=path.join(root,"state");
  const script=`
  import {promises as fs} from 'node:fs'; import path from 'node:path';
  import {configureStateScope,TransferState,plannedOriginal,acquireDestinationLock,transferOriginal} from ${JSON.stringify(pathToFileURL(bundle).href)};
  const output=process.argv[1],mode=process.argv[2],two=process.argv[3]==='true',fileMode=Number(process.argv[4]);
  const config={baseUrl:'https://synthetic.invalid',apiKey:'fixture-only-key',defaultOutput:output,sslVerify:true,concurrency:1,maxRetries:0,downloadTimeout:1000};
  configureStateScope(config,'fixture');
  const lock=await acquireDestinationLock(output);
  const state=await TransferState.open(lock);
  const kill=()=>process.kill(process.pid,'SIGKILL');
  try {
    if(mode==='recover'||mode==='recover-chmod-error'){
      if(mode==='recover-chmod-error'){
        const open=fs.open.bind(fs);fs.open=async(...args)=>{const h=await open(...args);if(String(args[0]).endsWith('asset.jpg'))h.chmod=async()=>{throw Error('synthetic unsupported chmod')};return h;};
      }
      await state.recover();console.log('RECOVERED');
    }
    else{
      const request=plannedOriginal('album',{id:'asset'},'Album','asset.jpg');
      const second=plannedOriginal('album',{id:'second'},'Album','second.jpg');
      const job=await state.start(two?[request,second]:[request],{selectedAlbums:1,missing:0,resume:false,fileMode});
      if(mode==='job')kill();
      const dir=path.join(lock.root,'Album');await fs.mkdir(dir,{mode:0o700,recursive:true});
      const hooks=state.hooks(job,request);
      const wrapped={...hooks};
      if(mode==='opening'){wrapped.begin=async p=>{await hooks.begin(p);kill()};}
      if(mode==='opened'){wrapped.opened=async p=>{await hooks.opened(p);kill()};}
      if(mode==='prepared'){wrapped.prepared=async p=>{await hooks.prepared(p);kill()};}
      if(mode==='before-db-commit'){wrapped.committed=async()=>kill();}
      if(mode==='after-db-commit'){wrapped.committed=async()=>{await hooks.committed();kill()};}
      if(mode==='db-error'){wrapped.committed=async()=>{throw new Error('synthetic commit error')};}
      if(mode==='linked'){const link=fs.link.bind(fs);fs.link=async(...args)=>{await link(...args);kill()};}
      if(mode==='unlinked'){const unlink=fs.unlink.bind(fs);fs.unlink=async(...args)=>{await unlink(...args);if(String(args[0]).endsWith('.part'))kill();};}
      if(mode==='chmod'||mode==='chmod-error'||mode==='chmod-noop'){
        const open=fs.open.bind(fs);fs.open=async(...args)=>{const handle=await open(...args);if(String(args[0]).endsWith('.part')){const chmod=handle.chmod.bind(handle);handle.chmod=async(...m)=>{if(mode==='chmod-error')throw Error('synthetic unsupported chmod');if(mode==='chmod-noop')return;await chmod(...m);kill();};}return handle;};
      }
      const bytes=Buffer.from('synthetic-original');
      try{
        await transferOriginal(async()=>({body:new ReadableStream({start(c){c.enqueue(bytes);c.close()}}),contentLength:bytes.length,async close(){}}),path.join(dir,'asset.jpg'),{timeoutMs:1000,maxRetries:0,destinationRoot:dir,journal:wrapped,fileMode});
        await state.finish(job,'complete');
      }catch(error){await state.finish(job,'incomplete');throw error;}
    }
  }finally{state.close();lock.release();}
  `;
  return new Promise((resolve,reject)=>{
    const p=spawn(process.execPath,["--input-type=module","-e",script,output,mode,String(two),String(fileMode)],{env:{...process.env,IMMICH_STATE_DIR:state},stdio:["ignore","pipe","pipe"]});
    let out='',err='';p.stdout.on("data",c=>out+=c);p.stderr.on("data",c=>err+=c);
    const timer=setTimeout(()=>p.kill("SIGKILL"),6000);
    p.on("error",reject);p.on("exit",(code,signal)=>{clearTimeout(timer);resolve({code,signal,out,err});});
  });
}
async function dbSnapshot(root){
  const dir=path.join(root,"state","downloads"), name=(await fs.readdir(dir))[0];
  const db=new DatabaseSync(path.join(dir,name,"transfer-journal.sqlite"),{readOnly:true});
  try{return {jobs:db.prepare("SELECT status,planned_count,missing_count FROM jobs").all(),items:db.prepare("SELECT asset_id,status FROM items ORDER BY asset_id").all(),intents:db.prepare("SELECT status,temp_relative FROM intents").all(),proofs:db.prepare("SELECT asset_id,sha256,bytes,verification FROM proofs").all()};}
  finally{db.close();}
}
const finalFile=root=>path.join(root,"media","Album","asset.jpg");
async function recover(root){const result=await child(root,"recover");assert.equal(result.code,0,result.err);assert.match(result.out,/RECOVERED/);}
async function crash(root,stage,two=false,fileMode=0o600){ const result=await child(root,stage,two,fileMode);assert.equal(result.signal,"SIGKILL",result.err);return dbSnapshot(root); }

test("kill after job creation and opening records interruption and does not invent proof",async()=>{
  for(const stage of ["job","opening","opened"]){
    const root=path.join(fixture,stage);
    const before=await crash(root,stage,true);assert.equal(before.proofs.length,0);
    const temp=before.intents[0]?.temp_relative;
    await recover(root);const after=await dbSnapshot(root);
    assert.equal(after.jobs[0].status,"interrupted");
    assert.deepEqual(after.items.map(i=>i.status),["interrupted","interrupted"]);
    assert.equal(after.proofs.length,0);
    await assert.rejects(fs.lstat(finalFile(root)),e=>e.code==="ENOENT");
    if(stage==="opened"){assert.ok((await fs.lstat(path.join(root,"media",temp))).isFile(),"owned incomplete part held rather than deleted");}
  }
});

test("kill after prepared durable receipt, after link before DB proof, and after proof before cleanup recovers exact file once",async()=>{
  for(const stage of ["prepared","before-db-commit","after-db-commit"]){
    const root=path.join(fixture,stage);const before=await crash(root,stage);
    assert.equal(before.jobs[0].status,"running");
    assert.equal(before.intents[0].status,stage==="after-db-commit"?"settled":"prepared");
    if(stage==="prepared")await assert.rejects(fs.lstat(finalFile(root)),e=>e.code==="ENOENT");
    else assert.equal(await fs.readFile(finalFile(root),"utf8"),sample.toString());
    await recover(root);
    const after=await dbSnapshot(root);
    assert.equal(after.jobs[0].status,"complete");assert.equal(after.items[0].status,"committed");
    assert.equal(after.proofs.length,1);assert.equal(after.proofs[0].sha256,digest);assert.equal(after.proofs[0].bytes,sample.length);assert.equal(after.proofs[0].verification,"local-only");
    assert.equal(after.intents[0].status,"cleaned");
    assert.deepEqual(await fs.readdir(path.dirname(finalFile(root))),["asset.jpg"]);
    const identity=(await fs.stat(finalFile(root))).ino;
    await recover(root);assert.deepEqual(await dbSnapshot(root),after);
    assert.equal((await fs.stat(finalFile(root))).ino,identity);
  }
});

test("recovered first file with second unstarted remains interrupted, no false complete",async()=>{
  const root=path.join(fixture,"two");
  await crash(root,"before-db-commit",true);await recover(root);
  const state=await dbSnapshot(root);assert.equal(state.jobs[0].status,"interrupted");
  assert.deepEqual(state.items.map(i=>[i.asset_id,i.status]),[["asset","committed"],["second","interrupted"]]);
  assert.equal(state.proofs.length,1);
});

test("DB failure after publication remains incomplete before recovery; final bytes reconciled exactly",async()=>{
  const root=path.join(fixture,"db-failure");const result=await child(root,"db-error");
  assert.equal(result.code,1,result.err);assert.match(result.err,/reconciliation/);
  const before=await dbSnapshot(root);assert.equal(before.jobs[0].status,"incomplete");assert.equal(before.proofs.length,0);assert.equal(before.intents[0].status,"prepared");
  assert.equal(await fs.readFile(finalFile(root),"utf8"),sample.toString());
  await recover(root);const after=await dbSnapshot(root);assert.equal(after.proofs[0].sha256,digest);
  assert.equal(after.jobs[0].status,"incomplete","historical incomplete run must not be rewritten as successful");
  assert.equal(after.items[0].status,"committed");
});

test("replaced final or changed prepared bytes are unresolved conflict, not auto-overwritten or deleted",async()=>{
  for(const stage of ["wrong-final","wrong-temp"]){
    const root=path.join(fixture,stage);
    const before=await crash(root,stage==="wrong-final"?"before-db-commit":"prepared");
    const changed=stage==="wrong-final"?finalFile(root):path.join(root,"media",before.intents[0].temp_relative);
    await fs.unlink(changed); await fs.writeFile(changed,"unexpected-media",{mode:0o600});
    const result=await child(root,"recover");assert.notEqual(result.code,0);assert.match(result.err,/unresolved destination conflict/);
    const after=await dbSnapshot(root);assert.equal(after.intents[0].status,"conflict");assert.equal(after.items[0].status,"conflict");assert.equal(after.proofs.length,0);
    assert.equal(await fs.readFile(changed,"utf8"),"unexpected-media");
  }
});


test("shared-mode crash stages retain private partial paths; recovery commits only exact mode and bytes", {skip:process.platform==="win32"}, async()=>{
  for(const stage of ["prepared","linked","unlinked","chmod","before-db-commit","after-db-commit"]){
    const root=path.join(fixture,"shared-"+stage),before=await crash(root,stage,false,0o640);
    const temp=path.join(root,"media",before.intents[0].temp_relative),final=finalFile(root);
    const t=await fs.lstat(temp).catch(e=>{if(e.code==="ENOENT")return undefined;throw e;});
    const f=await fs.lstat(final).catch(e=>{if(e.code==="ENOENT")return undefined;throw e;});
    if(stage==="prepared"){assert.ok(t);assert.equal(f,undefined);}
    if(stage==="linked"){assert.ok(t&&f);assert.equal(f.mode&0o777,0o600);}
    if(stage==="unlinked"){assert.equal(t,undefined);assert.equal(f.mode&0o777,0o600);}
    if(t)assert.equal(t.mode&0o777,0o600);
    if(["chmod","before-db-commit","after-db-commit"].includes(stage)){assert.equal(t,undefined);assert.equal(f.mode&0o777,0o640);}
    assert.equal(before.proofs.length,stage==="after-db-commit"?1:0);
    await recover(root);const after=await dbSnapshot(root);
    assert.equal(after.proofs.length,1);assert.equal(after.proofs[0].sha256,digest);
    assert.equal((await fs.stat(final)).mode&0o777,0o640);assert.deepEqual(await fs.readFile(final),sample);
    await assert.rejects(fs.lstat(temp),e=>e.code==="ENOENT");
  }
});

test("failed chmod leaves complete private file unproven; failed recovery cannot claim success, retry safely finalizes exact inode",{skip:process.platform==="win32"},async()=>{
  const root=path.join(fixture,"shared-chmod-error"),failed=await child(root,"chmod-error",false,0o644);
  assert.notEqual(failed.code,0);assert.match(failed.err,/FILE_MODE_FAILED|Could not safely apply/);
  let snapshot=await dbSnapshot(root);assert.equal(snapshot.proofs.length,0);assert.equal(snapshot.intents[0].status,"prepared");
  const final=finalFile(root);assert.equal((await fs.stat(final)).mode&0o777,0o600);assert.deepEqual(await fs.readFile(final),sample);
  const stillFailed=await child(root,"recover-chmod-error");assert.notEqual(stillFailed.code,0);assert.equal((await dbSnapshot(root)).proofs.length,0);assert.equal((await fs.stat(final)).mode&0o777,0o600);
  await recover(root);snapshot=await dbSnapshot(root);assert.equal(snapshot.proofs.length,1);assert.equal((await fs.stat(final)).mode&0o777,0o644);
});

test("shared-mode recovery refuses replaced or symbolic final and never changes unrelated modes",{skip:process.platform==="win32"},async()=>{
  for(const stage of ["replacement","link"]){
    const root=path.join(fixture,"shared-conflict-"+stage);await crash(root,"linked",false,0o644);
    const final=finalFile(root),sentinel=path.join(root,"unrelated");await fs.unlink(final);await fs.writeFile(sentinel,"other",{mode:0o600});
    if(stage==="link")await fs.symlink(sentinel,final);else await fs.writeFile(final,"different",{mode:0o600});
    const result=await child(root,"recover");assert.notEqual(result.code,0);assert.equal((await dbSnapshot(root)).proofs.length,0);
    assert.equal((await fs.stat(sentinel)).mode&0o777,0o600);assert.equal(await fs.readFile(sentinel,"utf8"),"other");
    if(stage==="replacement"){assert.equal((await fs.stat(final)).mode&0o777,0o600);assert.equal(await fs.readFile(final,"utf8"),"different");}
    else assert.ok((await fs.lstat(final)).isSymbolicLink());
  }
});


test("non-enforced mode and settled metadata never silently claim a requested permission or modify existing files",{skip:process.platform==="win32"},async()=>{
  const unsupported=path.join(fixture,"shared-mode-noop"),failed=await child(unsupported,"chmod-noop",false,0o640);
  assert.notEqual(failed.code,0);assert.equal((await dbSnapshot(unsupported)).proofs.length,0);assert.equal((await fs.stat(finalFile(unsupported))).mode&0o777,0o600);
  const root=path.join(fixture,"shared-settled-changed");await crash(root,"after-db-commit",false,0o640);
  await fs.chmod(finalFile(root),0o600);await recover(root);assert.equal((await dbSnapshot(root)).proofs.length,1);assert.equal((await fs.stat(finalFile(root))).mode&0o777,0o600);
});
