import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, writeFile, mkdir, symlink, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { build } from "esbuild";

const result = await build({
  stdin: {
    contents: 'export * from "./src/lib/atomicTransfer"; export * from "./src/lib/transferPaths"; export * from "./src/lib/errors";',
    resolveDir: process.cwd(),
    loader: "ts",
  },
  bundle: true, platform: "node", target: "node24", format: "esm", write: false,
});
const { transferOriginal, TransferError, APIError, CancellationError, safeComponent, assetComponents, albumComponent, prepareAlbumDirectory, inspectExisting, localProof } =
  await import("data:text/javascript;base64," + Buffer.from(result.outputFiles[0].text).toString("base64"));

const digest = data => createHash("sha256").update(data).digest("hex");
const opts = { timeoutMs: 1000, idleTimeoutMs: 500, maxRetries: 0, backoffMs: 1 };

async function fixture(t, handler) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  });
  const url = `http://127.0.0.1:${server.address().port}/original`;
  return async signal => {
    const res = await fetch(url, { signal, redirect: "error" });
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      throw new APIError("Synthetic status", res.status);
    }
    const value = res.headers.get("content-length");
    return { body: res.body, contentLength: value === null ? undefined : Number(value),
      close: async () => { await res.body?.cancel().catch(() => {}); } };
  };
}
async function directory(t) {
  const root = await mkdtemp(path.join(tmpdir(), "immich-transfer-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function assertEmpty(root) {
  assert.deepEqual(await readdir(root), []);
}

test("verified binary original publishes once, hashes incrementally, no temp remains", async t => {
  const root = await directory(t); const bytes = Buffer.from("synthetic-media");
  const open = await fixture(t, (_req,res) => { res.writeHead(200, { "content-length": bytes.length }); res.end(bytes); });
  const target = path.join(root, "original.bin");
  const receipt = await transferOriginal(open,target,{...opts,expectedSize:bytes.length,trustedDigest:{algorithm:"sha256",hex:digest(bytes)}});
  assert.deepEqual(receipt,{ bytes:bytes.length, sha256:digest(bytes), verification:"remote-verified" });
  assert.deepEqual(await readFile(target),bytes);
  assert.deepEqual(await readdir(root),["original.bin"]);
  if(process.platform!=="win32") assert.equal((await stat(target)).mode & 0o777,0o600);
});

test("opaque or absent remote digest stays local-only; changed bytes cannot match prior proof", async t => {
  const root = await directory(t); const bytes = Buffer.from("original");
  const open = await fixture(t, (_req,res) => { res.writeHead(200); res.end(bytes); });
  const target=path.join(root,"original.bin");
  const receipt=await transferOriginal(open,target,opts);
  assert.equal(receipt.verification,"local-only");
  const record=await inspectExisting(target);
  assert.deepEqual(record,{exists:true,bytes:bytes.length,sha256:digest(bytes)});
  const asset={id:"id",checksum:"opaque"};
  const proof=localProof(asset,"original.bin",receipt.bytes,receipt.sha256);
  assert.match(proof,/^local-sha256-v1:/);
  assert.notEqual(proof,asset.checksum);
  assert.notEqual(proof,localProof({...asset,checksum:"changed"},"original.bin",receipt.bytes,receipt.sha256));
  await writeFile(target,"different");
  const next=await inspectExisting(target);
  assert.notEqual(proof,localProof(asset,"original.bin",next.bytes,next.sha256));
});

test("stalled body aborts before deadline and removes owned temp", async t => {
  const root=await directory(t);
  const open=await fixture(t,(_req,res)=>{res.writeHead(200);res.flushHeaders();res.write("partial");});
  const start=Date.now();
  await assert.rejects(transferOriginal(open,path.join(root,"stall.bin"),{...opts,timeoutMs:800,idleTimeoutMs:60}),
    err=>err instanceof TransferError && err.code==="TRANSFER_IDLE");
  assert.ok(Date.now()-start<1200);
  await assertEmpty(root);
});

test("progressing body can complete beyond a shorter deadline while bounded by a larger one", async t=>{
  const root=await directory(t);
  const open=await fixture(t,(_req,res)=>{
    res.writeHead(200,{"content-length":4});res.flushHeaders();
    let n=0;const timer=setInterval(()=>{res.write("x");if(++n===4){clearInterval(timer);res.end();}},45);
    res.on("close",()=>clearInterval(timer));
  });
  const start=Date.now();
  const receipt=await transferOriginal(open,path.join(root,"progress.bin"),{...opts,timeoutMs:1000,idleTimeoutMs:300});
  assert.ok(Date.now()-start>=120);assert.equal(receipt.bytes,4);
  assert.equal(await readFile(path.join(root,"progress.bin"),"utf8"),"xxxx");
});

test("active slow body still obeys overall transfer deadline", async t=>{
  const root=await directory(t);
  const open=await fixture(t,(_req,res)=>{
    res.writeHead(200);res.flushHeaders();
    const timer=setInterval(()=>res.write("x"),15);
    res.on("close",()=>clearInterval(timer));
  });
  await assert.rejects(transferOriginal(open,path.join(root,"slow.bin"),{...opts,timeoutMs:160,idleTimeoutMs:100}),
    err=>err instanceof TransferError && err.code==="TRANSFER_TIMEOUT");
  await assertEmpty(root);
});

test("client disconnect/truncation fails safely with no final file", async t=>{
  const root=await directory(t);
  const open=await fixture(t,(_req,res)=>{
    res.writeHead(200,{"content-length":12});res.flushHeaders();res.write("abc");
    setTimeout(()=>res.destroy(),20);
  });
  await assert.rejects(transferOriginal(open,path.join(root,"short.bin"),opts));
  await assertEmpty(root);
});

test("known mismatched size or digest fails without publication", async t=>{
  const root=await directory(t);
  const open=await fixture(t,(_req,res)=>{res.writeHead(200,{"content-length":3});res.end("abc");});
  await assert.rejects(transferOriginal(open,path.join(root,"size.bin"),{...opts,expectedSize:4}),err=>err.code==="INTEGRITY_LENGTH");
  await assert.rejects(transferOriginal(open,path.join(root,"digest.bin"),{...opts,trustedDigest:{algorithm:"sha256",hex:digest("not-abc")}}),err=>err.code==="INTEGRITY_CHECKSUM");
  await assertEmpty(root);
});

test("size limit also protects unknown-length chunked transfers", async t=>{
  const root=await directory(t);
  const open=await fixture(t,(_req,res)=>{res.writeHead(200);res.write("abc");res.end("def");});
  await assert.rejects(transferOriginal(open,path.join(root,"large.bin"),{...opts,maxBytes:4}),err=>err.code==="SIZE_LIMIT");
  await assertEmpty(root);
});

test("retry budget applies to transient 503 only; 401 has no retry", async t=>{
  const root=await directory(t);
  let attempts=0;
  const transient=await fixture(t,(_req,res)=>{attempts++;if(attempts===1){res.writeHead(503);res.end();}else{res.writeHead(200);res.end("ok");}});
  await transferOriginal(transient,path.join(root,"retry.bin"),{...opts,maxRetries:1});
  assert.equal(attempts,2);
  let unauthorized=0;
  const auth=await fixture(t,(_req,res)=>{unauthorized++;res.writeHead(401);res.end();});
  await assert.rejects(transferOriginal(auth,path.join(root,"auth.bin"),{...opts,maxRetries:3}),err=>err.statusCode===401);
  assert.equal(unauthorized,1);
  assert.deepEqual(await readdir(root),["retry.bin"]);
});

test("Retry-After longer than budget or malformed is not retried early", async t=>{
  const root=await directory(t);let count=0;
  const open=async()=>{count++;throw new APIError("429",429,null,30_000);};
  await assert.rejects(transferOriginal(open,path.join(root,"rate.bin"),{...opts,maxRetries:3}),err=>err.statusCode===429);
  assert.equal(count,1);
  const malformed=async()=>{count++;throw new APIError("429",429,null,undefined,true);};
  await assert.rejects(transferOriginal(malformed,path.join(root,"invalid-rate.bin"),{...opts,maxRetries:3}),err=>err.statusCode===429);
  assert.equal(count,2);await assertEmpty(root);
});

test("cancel during transfer drains the reader and cleans temp file", async t=>{
  const root=await directory(t);
  const open=await fixture(t,(_req,res)=>{res.writeHead(200);res.flushHeaders();res.write("partial");});
  const ctrl=new AbortController();const timer=setTimeout(()=>ctrl.abort(),60);t.after(()=>clearTimeout(timer));
  await assert.rejects(transferOriginal(open,path.join(root,"cancel.bin"),{...opts,signal:ctrl.signal}),CancellationError);
  await assertEmpty(root);
});

test("destination already present, symlink, and atomic race never clobber bytes", async t=>{
  const root=await directory(t);
  const target=path.join(root,"existing.bin");await writeFile(target,"untouched");
  let opened=0;const open=await fixture(t,(_req,res)=>{opened++;res.writeHead(200);res.end("new");});
  await assert.rejects(transferOriginal(open,target,opts),err=>err.code==="DESTINATION_EXISTS");
  assert.equal(opened,0);assert.equal(await readFile(target,"utf8"),"untouched");
  if(process.platform!=="win32"){
    const link=path.join(root,"link.bin");await symlink(target,link);
    await assert.rejects(transferOriginal(open,link,opts),err=>err.code==="DESTINATION_EXISTS");
    await assert.rejects(inspectExisting(link),err=>err.code==="DESTINATION_EXISTS");
  }
  const raced=path.join(root,"race.bin");
  const raceOpen=await fixture(t,async(_req,res)=>{res.writeHead(200);res.write("n");await writeFile(raced,"rival");res.end("ew");});
  await assert.rejects(transferOriginal(raceOpen,raced,opts),err=>err.code==="DESTINATION_EXISTS");
  assert.equal(await readFile(raced,"utf8"),"rival");
  assert.ok(!(await readdir(root)).some(f=>f.endsWith(".part")));
});

test("directory traversal and symlink escape are rejected", async t=>{
  const root=await directory(t);const outside=await directory(t);
  if(process.platform!=="win32"){
    await symlink(outside,path.join(root,"album"));
    await assert.rejects(prepareAlbumDirectory(root,"album"),err=>err.code==="DESTINATION_INVALID");
  }
  await assert.rejects(prepareAlbumDirectory(root,"../escape"),err=>err.code==="DESTINATION_INVALID");
  const open=await fixture(t,(_req,res)=>{res.writeHead(200);res.end("data");});
  await assert.rejects(transferOriginal(open,path.join(outside,"file"),{...opts,destinationRoot:root}),err=>err.code==="DESTINATION_INVALID");
  assert.deepEqual(await readdir(outside),[]);
});

test("safe component and deterministic filename/album collision policy",()=>{
  assert.ok(!safeComponent("../CON").includes("/"));
  const reserved=safeComponent("CON.txt");assert.notEqual(reserved,"CON.txt");
  const safe=safeComponent("\u0000../\uDC00😀".repeat(200));
  assert.ok(Buffer.byteLength(safe)<=240);assert.ok(!/[\u0000/\\]/.test(safe));
  const assets=[{id:"b",originalFileName:"Photo.JPG"},{id:"a",originalFileName:"photo.jpg"},{id:"c",originalFileName:"ordinary.mov"}];
  const first=assetComponents(assets), second=assetComponents([...assets].reverse());
  assert.deepEqual(first,second);
  assert.equal(new Set([...first.values()].map(x=>x.toLowerCase())).size,3);
  assert.equal(first.get("c"),"ordinary.mov");
  assert.notEqual(albumComponent("Shared","1"),albumComponent("Shared","2"));
  assert.throws(()=>assetComponents([assets[0],assets[0]]),err=>err.code==="DUPLICATE_MEMBERSHIP");
});
