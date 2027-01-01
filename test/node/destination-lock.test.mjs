import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { build } from 'esbuild';

let fixture;
let bundled;
let acquire;
const children = new Set();
before(async () => {
  const temp = await fs.realpath(tmpdir());
  fixture = await fs.mkdtemp(path.join(temp, 'immich-destination-lock-'));
  bundled = path.join(fixture, 'lock.mjs');
  await build({ entryPoints: ['src/lib/destinationLock.ts'], bundle: true, platform: 'node', format: 'esm', outfile: bundled });
  ({ acquireDestinationLock: acquire } = await import(pathToFileURL(bundled)));
});
after(async () => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) { const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited; }
  }
  await fs.rm(fixture, { recursive: true, force: true });
});
const dest = name => path.join(fixture, name);
const lockfile = root => path.join(root, '.immich-state', 'destination-lock.sqlite');
const expectCode = code => error => error?.code === code;

async function holder(root, profile, state) {
  const script = `import {acquireDestinationLock as acquire} from ${JSON.stringify(pathToFileURL(bundled).href)}; const lock=await acquire(process.argv[1]); console.log('LOCKED'); process.on('SIGTERM',()=>{lock.release();process.exit(0)});setInterval(()=>{},1000);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, root], {
    env: { ...process.env, IMMICH_PROFILE: profile, IMMICH_STATE_DIR: state }, stdio: ['ignore','pipe','pipe'],
  });
  children.add(child);
  let timer;
  try {
    await new Promise((resolve, reject) => {
      let output = ''; let errors = '';
      child.stderr.on('data', c => { errors += c; });
      child.stdout.on('data', c => { output += c; if (output.includes('LOCKED')) resolve(); });
      child.once('error', reject);
      child.once('exit', code => reject(new Error(`Holder exited ${code}: ${errors}`)));
      timer = setTimeout(() => reject(new Error('Holder did not acquire lock')), 5_000);
    });
  } finally { clearTimeout(timer); }
  return child;
}

test('actual cross-process same destination blocks across profiles and separate state roots, different destination remains independent; crash releases without reclaim', async () => {
  const a = dest('same'); const b = dest('other');
  const child = await holder(a, 'fixture-A', dest('fixture-state-a'));
  try {
    const original = await fs.stat(lockfile(a));
    const time = performance.now();
    await assert.rejects(acquire(a, { timeoutMs: 140 }), expectCode('DESTINATION_BUSY'));
    const elapsed = performance.now()-time;
    assert.ok(elapsed >= 120 && elapsed < 1_000, `busy wait ${elapsed}ms`);
    const alternate = await acquire(b); await alternate.assertHeld(); alternate.release();
    const busyNow = performance.now();
    await assert.rejects(acquire(a, { timeoutMs: 0 }), expectCode('DESTINATION_BUSY'));
    assert.ok(performance.now()-busyNow < 500);
    const exit = once(child, 'exit'); child.kill('SIGKILL'); await exit;
    const recovered = await acquire(a); await recovered.assertHeld(); recovered.release();
    const after = await fs.stat(lockfile(a));
    assert.equal(after.ino, original.ino); assert.equal(after.size, 0);
    assert.deepEqual(await fs.readdir(path.dirname(lockfile(a))), ['destination-lock.sqlite']);
  } finally { if (child.exitCode === null && !child.signalCode) { const exited = once(child,'exit'); child.kill('SIGKILL'); await exited; } }
});

test('same process exclusion, idempotent release and canonical ancestor alias convergence', async () => {
  const base=dest('base'); await fs.mkdir(base,{mode:0o700}); const alias=dest('alias'); await fs.symlink(base,alias,'dir');
  const actual=path.join(base,'child'); const lock=await acquire(actual);
  try {
    assert.equal(lock.root, actual);
    await assert.rejects(acquire(path.join(alias,'child'),{timeoutMs:0}), expectCode('DESTINATION_BUSY'));
    await assert.rejects(acquire(alias,{timeoutMs:0}),expectCode('DESTINATION_INVALID'));
  } finally { lock.release(); lock.release(); }
  await assert.rejects(lock.assertHeld(),expectCode('DESTINATION_LOCK_FAILED'));
  const again=await acquire(path.join(alias,'child')); assert.equal(again.root,actual); again.release();
});

test('abort wait is prompt, pre-abort leaves no destination, invalid budgets rejected', async () => {
  const root=dest('cancel');const lock=await acquire(root);const controller=new AbortController();
  try {
    const started=performance.now();const waiting=acquire(root,{timeoutMs:2_000,signal:controller.signal});
    setTimeout(()=>controller.abort(),70);await assert.rejects(waiting,error=>error?.name==='CancellationError'||error?.code==='CANCELLED');
    assert.ok(performance.now()-started<800); await lock.assertHeld();
    await assert.rejects(acquire(dest('absent'),{signal:controller.signal}));
    await assert.rejects(fs.lstat(dest('absent')),error=>error.code==='ENOENT');
    await assert.rejects(acquire(dest('bad-budget'),{timeoutMs:2001}),expectCode('DESTINATION_LOCK_OPTIONS'));
  } finally { lock.release(); }
});

test('unsafe directory, metadata link, hard-link, unexpected bytes and sidecar are rejected without touching originals', async () => {
  for (const kind of ['dirlink','locklink','hardlink','content','sidecar']) {
    const root=dest(kind);await fs.mkdir(root,{mode:0o700}); const metadata=path.dirname(lockfile(root));
    const other=dest('original-'+kind);await fs.writeFile(other,'not application metadata',{mode:0o600});
    if(kind==='dirlink'){await fs.symlink(dest('other'),metadata,'dir');}
    else {await fs.mkdir(metadata,{mode:0o700}); if(kind==='locklink')await fs.symlink(other,lockfile(root));
      if(kind==='hardlink')await fs.link(other,lockfile(root)); if(kind==='content')await fs.writeFile(lockfile(root),'not empty',{mode:0o600});
      if(kind==='sidecar'){await fs.writeFile(lockfile(root),'',{mode:0o600});await fs.symlink(other,lockfile(root)+'-journal');}}
    await assert.rejects(acquire(root),expectCode('DESTINATION_INVALID'));
    assert.equal(await fs.readFile(other,'utf8'),'not application metadata');
    if(kind==='content')assert.equal(await fs.readFile(lockfile(root),'utf8'),'not empty');
  }
  if(process.platform!=='win32'){
    const insecure=dest('insecure');await fs.mkdir(insecure,{mode:0o777});await fs.chmod(insecure,0o777);
    await assert.rejects(acquire(insecure),expectCode('DESTINATION_INVALID'));
    const root=dest('bad-mode');await fs.mkdir(root,{mode:0o700});await fs.mkdir(path.dirname(lockfile(root)),{mode:0o700});await fs.writeFile(lockfile(root),'',{mode:0o644});
    await assert.rejects(acquire(root),expectCode('DESTINATION_INVALID'));
  }
});

test('lock metadata identity change detected before next protected action; no auto delete or stale steal', async () => {
  const root=dest('identity');const handle=await acquire(root); const original=lockfile(root)+'.moved';
  await fs.rename(lockfile(root),original);await fs.writeFile(lockfile(root),'',{mode:0o600});
  try {await assert.rejects(handle.assertHeld(),expectCode('DESTINATION_INVALID'));assert.equal((await fs.stat(original)).size,0);}
  finally {handle.release();}
});
