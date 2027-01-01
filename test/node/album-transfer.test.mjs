import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { mkdtemp, readdir, readFile, rm, stat, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { build } from "esbuild";
import { pathToFileURL } from "node:url";

test("album transfer and scoped SQLite state report partial, resume and no-overwrite honestly", async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "immich-album-transfer-")));
  const output = path.join(root, "media"), configPath = path.join(root,"config"), state = path.join(root,"state"), cache = path.join(root,"cache");
  const envKeys = ["IMMICH_CONFIG_DIR","IMMICH_STATE_DIR","IMMICH_CACHE_DIR","IMMICH_ALLOW_INSECURE_HTTP"];
  const old = Object.fromEntries(envKeys.map(k => [k,process.env[k]]));
  process.env.IMMICH_CONFIG_DIR=configPath; process.env.IMMICH_STATE_DIR=state;
  process.env.IMMICH_CACHE_DIR=cache; process.env.IMMICH_ALLOW_INSECURE_HTTP="true";
  const first="10000000-0000-4000-8000-000000000001", second="10000000-0000-4000-8000-000000000002";
  const albumId="10000000-0000-4000-8000-000000000003", calls=new Map();
  let allowSecond=false;
  const server=createServer((req,res)=>{
    if(req.url==="/api/server/version"){
      assert.equal(req.headers["x-api-key"],undefined);
      res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify({major:4,minor:0,patch:1,prerelease:null,featureLevel:1}));return;
    }
    const match=req.url.match(/^\/api\/assets\/([^/]+)\/original$/);
    if(!match){res.writeHead(404);res.end();return;}
    assert.equal(req.headers["x-api-key"],"synthetic-transfer-key");
    const id=match[1];calls.set(id,(calls.get(id)??0)+1);
    if(id===second&&!allowSecond){res.writeHead(401);res.end();return;}
    const bytes=Buffer.from(id===first?"first-media":"second-media");
    res.writeHead(200,{"content-type":"application/octet-stream","content-length":bytes.length});res.end(bytes);
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  let impl;
  t.after(async()=>{
    server.closeAllConnections?.();await new Promise(resolve=>server.close(resolve));
    for(const key of envKeys){if(old[key]===undefined)delete process.env[key];else process.env[key]=old[key];}
    await rm(root,{recursive:true,force:true});
  });
  const bundle=await build({stdin:{contents:`
    export {downloadAlbum} from "./src/lib/download";
    export {configureStateScope} from "./src/config/runtime";
    export {configureLogging} from "./src/lib/logger";
  `,resolveDir:process.cwd(),loader:"ts"},bundle:true,platform:"node",target:"node24",format:"esm",write:false});
  const bundlePath=path.join(root,"bundle.mjs"); await writeFile(bundlePath,bundle.outputFiles[0].text);
  impl=await import(pathToFileURL(bundlePath).href);
  impl.configureLogging({machine:true});
  const config={apiKey:"synthetic-transfer-key",baseUrl:`http://127.0.0.1:${server.address().port}`,defaultOutput:output,sslVerify:true,concurrency:2,maxRetries:0,downloadTimeout:1000};
  const album={id:albumId,albumName:"Synthetic",assetCount:2,assets:[{id:first,originalFileName:"same.jpg"},{id:second,originalFileName:"same.jpg"}]};
  const dry=await impl.downloadAlbum(album,output,{config,dryRun:true});
  assert.deepEqual([dry.downloaded,dry.skipped,dry.failed,dry.planned],[0,0,0,2]);
  await assert.rejects(stat(output),err=>err.code==="ENOENT");
  impl.configureStateScope(config,"synthetic-test");
  const partial=await impl.downloadAlbum(album,output,{config});
  assert.deepEqual([partial.downloaded,partial.skipped,partial.failed],[1,0,1]);
  assert.equal(calls.get(first),1);assert.equal(calls.get(second),1);
  const dir=path.join(output,(await readdir(output)).find(name=>name!==".immich-state"));
  const prior=(await readdir(dir)).sort();assert.equal(prior.length,1);
  assert.equal(await readFile(path.join(dir,prior[0]),"utf8"),"first-media");
  allowSecond=true;
  const resumed=await impl.downloadAlbum(album,output,{config,resumeFailed:true});
  assert.deepEqual([resumed.downloaded,resumed.skipped,resumed.failed],[1,0,0]);
  assert.equal(calls.get(first),1);assert.equal(calls.get(second),2);
  const finalFiles=(await readdir(dir)).sort();
  assert.equal(finalFiles.length,2);assert.ok(finalFiles.every(f=>!f.endsWith(".part")));
  const normal=await impl.downloadAlbum({...album,assets:[...album.assets].reverse()},output,{config});
  assert.deepEqual([normal.downloaded,normal.skipped,normal.failed,normal.localVerified],[0,2,0,2]);
  const forced=await impl.downloadAlbum(album,output,{config,force:true});
  assert.deepEqual([forced.downloaded,forced.skipped,forced.failed],[0,0,2]);
  const afterForce=await impl.downloadAlbum(album,output,{config});
  assert.deepEqual([afterForce.downloaded,afterForce.skipped,afterForce.failed,afterForce.localVerified],[0,2,0,2]);
  assert.equal(calls.get(first),1);assert.equal(calls.get(second),2);
  assert.deepEqual((await readdir(dir)).sort(),finalFiles);
  const scopeDir=path.join(state,"downloads",(await readdir(path.join(state,"downloads")))[0]);
  assert.ok((await stat(path.join(scopeDir,"transfer-journal.sqlite"))).isFile());
  await assert.rejects(stat(path.join(scopeDir,"downloads.db")),error=>error.code==="ENOENT");
});
