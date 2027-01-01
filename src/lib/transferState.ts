import { createHash, randomUUID } from "node:crypto";
import { promises as fs, constants } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ensurePrivateDirectory } from "../config/privateFiles";
import { runtimeStateDirectory } from "../config/runtime";
import { TRANSFER_JOURNAL_APPLICATION_ID } from "../config/scopeCompatibility";
export { TRANSFER_JOURNAL_APPLICATION_ID } from "../config/scopeCompatibility";
import { AppError } from "./errors";
import type { DestinationLock } from "./destinationLock";
import type { TransferIntentPaths, TransferIdentity, TransferJournalHooks, TransferReceipt } from "./atomicTransfer";
import { finalizePublishedOutputMode, OutputFileModeError, PRIVATE_OUTPUT_MODE, requireSupportedOutputMode, validOutputFileMode, type OutputFileMode } from "./outputFileMode";
import { inspectExisting } from "./transferPaths";

export interface LegacyHistoryRecord { albumId:string; assetId:string; status:"downloaded"|"failed"|"skip"; reportedAt:number|null }
export interface PlannedOriginal {
  albumId: string;
  assetId: string;
  relative: string;
  sourceIdentity: string;
  expectedSize?: number;
}
type ItemStatus = "planned" | "transferring" | "committed" | "local_verified" | "filtered" | "failed" | "interrupted" | "conflict";
type JobStatus = "running" | "complete" | "incomplete" | "cancelled" | "interrupted";
type IntentState = "opening" | "opened" | "prepared" | "settled" | "cleaned" | "abandoned" | "conflict";
interface IntentRow {
  id: string; job_id: string; album_id: string; asset_id: string; relative: string; temp_relative: string;
  parent_dev: number; parent_ino: number; temp_dev: number | null; temp_ino: number | null;
  bytes: number | null; sha256: string | null; verification: string | null; status: IntentState;
}
interface ItemRow { relative: string; source_identity: string; status: ItemStatus; expected_size:number|null }
const fail = () => new AppError("Durable transfer state could not be safely established or updated", "TRANSFER_STATE");
const conflict = () => new AppError("Transfer journal contains an unresolved destination conflict", "TRANSFER_CONFLICT");
const now = () => Date.now();
function relativePath(s: string): string {
  const parts = s.split(path.sep);
  if (parts.length !== 2 || parts.some(p => !p || p === "." || p === ".." || path.basename(p) !== p || /[\\/\u0000]/.test(p)) || path.isAbsolute(s)) throw fail();
  return s;
}
function same(a: { dev: number; ino: number }, dev: number, ino: number): boolean { return a.dev === dev && a.ino === ino; }
async function lstat(file: string) {
  try { return await fs.lstat(file); } catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw err; }
}
function sourceIdentity(asset: { id: string; checksum?: string }, filename: string): string {
  return createHash("sha256").update(JSON.stringify([asset.id, filename, asset.checksum ?? null])).digest("hex");
}
export const plannedOriginal = (albumId: string, asset: { id: string; checksum?: string }, albumName: string, filename: string, expectedSize?:number): PlannedOriginal =>
  ({ albumId, assetId: asset.id, relative: relativePath(path.join(albumName, filename)), sourceIdentity: sourceIdentity(asset, filename), expectedSize });

export class TransferState {
  private constructor(private readonly db: DatabaseSync, readonly lock: DestinationLock) {}
  static async open(lock: DestinationLock): Promise<TransferState> {
    await lock.assertHeld();
    const dir = runtimeStateDirectory();
    ensurePrivateDirectory(dir);
    const file = path.join(dir, "transfer-journal.sqlite");
    try {
      const handle = await fs.open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
      await handle.close();
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw fail(); }
    for (const name of [file, file + "-wal", file + "-shm", file + "-journal"]) {
      const info = await lstat(name);
      if (info && (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 ||
          (process.platform !== "win32" && ((info.mode & 0o077) !== 0 || (process.getuid && process.getuid() !== info.uid))))) throw fail();
    }
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(file);
      db.exec("PRAGMA busy_timeout=1000; PRAGMA foreign_keys=ON;");
      const scopeId=path.basename(dir);
      if(!/^v2-[a-f0-9]{64}$/.test(scopeId)) throw fail();
      const marker=db.prepare("PRAGMA application_id").get()?.application_id;
      const version = db.prepare("PRAGMA user_version").get()?.user_version;
      if (version === 0) {
        const existing = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
        if (existing.length || marker !== 0) throw fail();
        db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
        db.exec(`BEGIN IMMEDIATE;
          CREATE TABLE scope (id INTEGER PRIMARY KEY CHECK(id=1), root TEXT NOT NULL, scope_id TEXT NOT NULL);
          CREATE TABLE jobs (id TEXT PRIMARY KEY, started_ms INTEGER NOT NULL, ended_ms INTEGER, status TEXT NOT NULL CHECK(status IN ('running','complete','incomplete','cancelled','interrupted')), selected_albums INTEGER NOT NULL, planned_count INTEGER NOT NULL, missing_count INTEGER NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('download','resume-failed')));
          CREATE TABLE items (job_id TEXT NOT NULL REFERENCES jobs(id), album_id TEXT NOT NULL, asset_id TEXT NOT NULL,
            relative TEXT NOT NULL, source_identity TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('planned','transferring','committed','local_verified','filtered','failed','interrupted','conflict')),
            error_code TEXT, updated_ms INTEGER NOT NULL, PRIMARY KEY(job_id,album_id,asset_id));
          CREATE TABLE intents (id TEXT PRIMARY KEY, job_id TEXT NOT NULL, album_id TEXT NOT NULL, asset_id TEXT NOT NULL,
            relative TEXT NOT NULL, temp_relative TEXT NOT NULL, parent_dev INTEGER NOT NULL, parent_ino INTEGER NOT NULL,
            temp_dev INTEGER, temp_ino INTEGER, bytes INTEGER, sha256 TEXT, verification TEXT,
            status TEXT NOT NULL CHECK(status IN ('opening','opened','prepared','settled','cleaned','abandoned','conflict')), updated_ms INTEGER NOT NULL,
            FOREIGN KEY(job_id,album_id,asset_id) REFERENCES items(job_id,album_id,asset_id));
          CREATE TABLE proofs (album_id TEXT NOT NULL, asset_id TEXT NOT NULL, relative TEXT NOT NULL UNIQUE,
            source_identity TEXT NOT NULL, bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, verification TEXT NOT NULL,
            intent_id TEXT NOT NULL REFERENCES intents(id), verified_ms INTEGER NOT NULL, PRIMARY KEY(album_id,asset_id));
          CREATE INDEX intent_pending ON intents(status,job_id);
          CREATE INDEX item_recent ON items(album_id,asset_id,updated_ms);
          PRAGMA application_id=${TRANSFER_JOURNAL_APPLICATION_ID}; PRAGMA user_version=1;`);
        db.prepare("INSERT INTO scope VALUES(1,?,?)").run(lock.root,scopeId);
        db.exec("COMMIT");
      } else {
        if (![1,2,3,4].includes(Number(version)) || marker !== TRANSFER_JOURNAL_APPLICATION_ID) throw fail();
        const scope = db.prepare("SELECT root,scope_id FROM scope WHERE id=1").get();
        if (scope?.root !== lock.root || scope?.scope_id !== scopeId) throw fail();
        db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
      }
      if(Number(version)<2){
        db.exec(`BEGIN IMMEDIATE;
          CREATE TABLE legacy_imports(source_hash TEXT PRIMARY KEY, imported_ms INTEGER NOT NULL, total INTEGER NOT NULL);
          CREATE TABLE legacy_records(source_hash TEXT NOT NULL REFERENCES legacy_imports(source_hash), album_id TEXT NOT NULL, asset_id TEXT NOT NULL,
            reported_status TEXT NOT NULL CHECK(reported_status IN ('downloaded','failed','skip')), reported_ms INTEGER,
            PRIMARY KEY(source_hash,album_id,asset_id));
          PRAGMA user_version=2;
          COMMIT;`);
      }
      if(Number(version)<3){
        db.exec(`BEGIN IMMEDIATE;
          ALTER TABLE jobs ADD COLUMN plan_version INTEGER NOT NULL DEFAULT 2;
          ALTER TABLE jobs ADD COLUMN limit_bytes INTEGER;
          ALTER TABLE jobs ADD COLUMN resumed_from TEXT REFERENCES jobs(id);
          ALTER TABLE items ADD COLUMN expected_size INTEGER;
          ALTER TABLE intents ADD COLUMN acknowledged_ms INTEGER;
          PRAGMA user_version=3;
          COMMIT;`);
      }
      if(Number(version)<4){
        db.exec(`BEGIN IMMEDIATE;
          ALTER TABLE jobs ADD COLUMN file_mode INTEGER NOT NULL DEFAULT 384 CHECK(file_mode IN (384,416,420));
          PRAGMA user_version=4;
          COMMIT;`);
      }
      return new TransferState(db, lock);
    } catch { db?.close(); throw fail(); }
  }
  close(): void { this.db.close(); }
  private transaction<T>(write: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const result = write(); this.db.exec("COMMIT"); return result; }
    catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  private item(jobId: string, request: PlannedOriginal): ItemRow {
    const row = this.db.prepare("SELECT relative,source_identity,status,expected_size FROM items WHERE job_id=? AND album_id=? AND asset_id=?").get(jobId,request.albumId,request.assetId) as unknown as ItemRow | undefined;
    if (!row || row.relative !== request.relative || row.source_identity !== request.sourceIdentity || row.expected_size !== (request.expectedSize??null)) throw fail();
    return row;
  }
  async importLegacy(sourceHash:string,records:LegacyHistoryRecord[]):Promise<{ imported:number; alreadyImported:boolean }>{
    await this.lock.assertHeld();
    if(!/^[a-f0-9]{64}$/.test(sourceHash)||records.length>250_000)throw fail();
    return this.transaction(()=>{
      const existing=this.db.prepare("SELECT total FROM legacy_imports WHERE source_hash=?").get(sourceHash);
      if(existing){if(existing.total!==records.length)throw fail();return {imported:0,alreadyImported:true};}
      this.db.prepare("INSERT INTO legacy_imports VALUES(?,?,?)").run(sourceHash,now(),records.length);
      const insert=this.db.prepare("INSERT INTO legacy_records VALUES(?,?,?,?,?)");
      for(const record of records)insert.run(sourceHash,record.albumId,record.assetId,record.status,record.reportedAt);
      return {imported:records.length,alreadyImported:false};
    });
  }
  async start(items: PlannedOriginal[], metadata: {selectedAlbums: number; missing: number; resume: boolean; limitBytes?:number; resumeJobId?:string; fileMode?:OutputFileMode}): Promise<string> {
    await this.lock.assertHeld();
    const id = randomUUID();
    const fileMode=metadata.fileMode??PRIVATE_OUTPUT_MODE;
    requireSupportedOutputMode(fileMode);
    this.transaction(() => {
      this.db.prepare("INSERT INTO jobs(id,started_ms,ended_ms,status,selected_albums,planned_count,missing_count,mode,plan_version,limit_bytes,resumed_from,file_mode) VALUES(?,?,NULL,'running',?,?,?,?,4,?,?,?)").run(id,now(),metadata.selectedAlbums,items.length+metadata.missing,metadata.missing,metadata.resume||metadata.resumeJobId?"resume-failed":"download",metadata.limitBytes??null,metadata.resumeJobId??null,fileMode);
      const insert = this.db.prepare("INSERT INTO items(job_id,album_id,asset_id,relative,source_identity,status,error_code,updated_ms,expected_size) VALUES(?,?,?,?,?,'planned',NULL,?,?)");
      for (const item of items) insert.run(id,item.albumId,item.assetId,relativePath(item.relative),item.sourceIdentity,now(),item.expectedSize??null);
    });
    return id;
  }
  async finish(jobId: string, status: JobStatus): Promise<void> {
    await this.lock.assertHeld();
    if (status === "complete" && (this.db.prepare("SELECT 1 FROM items WHERE job_id=? AND status NOT IN ('committed','local_verified','filtered') LIMIT 1").get(jobId) || this.db.prepare("SELECT missing_count FROM jobs WHERE id=?").get(jobId)?.missing_count !== 0)) throw fail();
    this.transaction(() => {
      if(status!=="complete") this.db.prepare("UPDATE items SET status='interrupted',error_code='TRANSFER_INTERRUPTED',updated_ms=? WHERE job_id=? AND status IN ('planned','transferring')").run(now(),jobId);
      if(Number(this.db.prepare("UPDATE jobs SET status=?,ended_ms=? WHERE id=? AND status='running'").run(status,now(),jobId).changes)!==1) throw fail();
    });
  }
  async setItem(jobId: string, request: PlannedOriginal, status: "local_verified" | "filtered" | "failed", reason: string | null = null): Promise<void> {
    await this.lock.assertHeld();
    const row = this.item(jobId,request);
    if (["committed","local_verified","filtered"].includes(row.status)) throw fail();
    this.db.prepare("UPDATE items SET status=?,error_code=?,updated_ms=? WHERE job_id=? AND album_id=? AND asset_id=?").run(status,reason,now(),jobId,request.albumId,request.assetId);
  }
  resumePlan(jobId:string):ExactResumePlan {return queryExactResumePlan(this.db,jobId);}
  async acknowledgeConflict(intentId:string,expectedUpdate:number):Promise<void>{
    await this.lock.assertHeld();
    if(Number(this.db.prepare("UPDATE intents SET acknowledged_ms=?,updated_ms=? WHERE id=? AND status='conflict' AND acknowledged_ms IS NULL AND updated_ms=?").run(now(),now(),intentId,expectedUpdate).changes)!==1)
      throw new AppError("Conflict changed after preview.","STATE_PLAN_CHANGED");
  }
  failed(albumId: string): Set<string> {
    // Most recent item wins; durable proof is a separate relation and never lost.
    const rows = this.db.prepare(`SELECT asset_id,status FROM (
      SELECT asset_id,items.status,row_number() OVER(PARTITION BY asset_id ORDER BY jobs.started_ms DESC,items.rowid DESC) AS ordinal
      FROM items JOIN jobs ON jobs.id=items.job_id WHERE album_id=?) WHERE ordinal=1 AND status IN ('failed','interrupted','conflict','planned','transferring')`).all(albumId);
    return new Set(rows.map(row => String(row.asset_id)));
  }
  matches(request: PlannedOriginal, file: { bytes: number; sha256: string }): boolean {
    return !!this.db.prepare("SELECT 1 FROM proofs WHERE album_id=? AND asset_id=? AND relative=? AND source_identity=? AND bytes=? AND sha256=?").get(request.albumId,request.assetId,request.relative,request.sourceIdentity,file.bytes,file.sha256);
  }
  hooks(jobId: string, request: PlannedOriginal): TransferJournalHooks {
    let id: string | undefined;
    const checked = () => { if (!id) throw fail(); return id; };
    const update = (from: IntentState, to: IntentState) => {
      if (Number(this.db.prepare("UPDATE intents SET status=?,updated_ms=? WHERE id=? AND status=?").run(to,now(),checked(),from).changes) !== 1) throw fail();
    };
    return {
      begin: async (paths: TransferIntentPaths) => {
        await this.lock.assertHeld();
        const rel = path.relative(this.lock.root, paths.finalPath), temp = path.relative(this.lock.root,paths.tempPath);
        if (relativePath(rel) !== request.relative || path.dirname(relativePath(temp)) !== path.dirname(rel) || !/^\.immich-[a-f0-9-]{36}\.part$/.test(path.basename(temp))) throw fail();
        const row = this.item(jobId,request);
        if (!["planned","transferring"].includes(row.status)) throw fail();
        id = randomUUID();
        this.transaction(() => {
          this.db.prepare("INSERT INTO intents(id,job_id,album_id,asset_id,relative,temp_relative,parent_dev,parent_ino,status,updated_ms) VALUES(?,?,?,?,?,?,?,?,'opening',?)").run(checked(),jobId,request.albumId,request.assetId,rel,temp,paths.parent.dev,paths.parent.ino,now());
          this.db.prepare("UPDATE items SET status='transferring',updated_ms=? WHERE job_id=? AND album_id=? AND asset_id=?").run(now(),jobId,request.albumId,request.assetId);
        });
      },
      opened: async (identity: TransferIdentity) => {
        await this.lock.assertHeld();
        if (Number(this.db.prepare("UPDATE intents SET status='opened',temp_dev=?,temp_ino=?,updated_ms=? WHERE id=? AND status='opening'").run(identity.dev,identity.ino,now(),checked()).changes) !== 1) throw fail();
      },
      prepared: async (receipt: TransferReceipt) => {
        await this.lock.assertHeld();
        if (Number(this.db.prepare("UPDATE intents SET status='prepared',bytes=?,sha256=?,verification=?,updated_ms=? WHERE id=? AND status='opened'").run(receipt.bytes,receipt.sha256,receipt.verification,now(),checked()).changes) !== 1) throw fail();
      },
      committed: async () => { await this.lock.assertHeld(); this.commit(this.intent(checked())); },
      cleaned: async () => { await this.lock.assertHeld(); update("settled","cleaned"); },
      abandoned: async () => {
        await this.lock.assertHeld();
        const row = this.intent(checked());
        if (row.status === "opening" || row.status === "opened") update(row.status,"abandoned");
      },
    };
  }
  private intent(id: string): IntentRow {
    const row = this.db.prepare("SELECT * FROM intents WHERE id=?").get(id) as unknown as IntentRow | undefined;
    if (!row) throw fail(); return row;
  }
  private commit(row: IntentRow): void {
    if (row.status !== "prepared" || !row.bytes || !row.sha256 || !row.verification || !/^[a-f0-9]{64}$/.test(row.sha256)) throw fail();
    this.transaction(() => {
      const source = this.db.prepare("SELECT source_identity FROM items WHERE job_id=? AND album_id=? AND asset_id=?").get(row.job_id,row.album_id,row.asset_id)?.source_identity;
      if (typeof source !== "string") throw fail();
      this.db.prepare(`INSERT INTO proofs VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(album_id,asset_id) DO UPDATE SET relative=excluded.relative,source_identity=excluded.source_identity,bytes=excluded.bytes,sha256=excluded.sha256,verification=excluded.verification,intent_id=excluded.intent_id,verified_ms=excluded.verified_ms`).run(row.album_id,row.asset_id,row.relative,source,row.bytes,row.sha256,row.verification,row.id,now());
      this.db.prepare("UPDATE intents SET status='settled',updated_ms=? WHERE id=? AND status='prepared'").run(now(),row.id);
      this.db.prepare("UPDATE items SET status='committed',error_code=NULL,updated_ms=? WHERE job_id=? AND album_id=? AND asset_id=?").run(now(),row.job_id,row.album_id,row.asset_id);
    });
  }
  private mark(row: IntentRow, status: "abandoned"|"conflict"): void {
    this.transaction(() => {
      this.db.prepare("UPDATE intents SET status=?,updated_ms=? WHERE id=?").run(status,now(),row.id);
      this.db.prepare("UPDATE items SET status=?,error_code=?,updated_ms=? WHERE job_id=? AND album_id=? AND asset_id=? AND status!='committed'").run(status==="conflict"?"conflict":"interrupted",status==="conflict"?"TRANSFER_CONFLICT":"TRANSFER_INTERRUPTED",now(),row.job_id,row.album_id,row.asset_id);
    });
  }
  private async qualified(file: string, row: IntentRow): Promise<boolean> {
    const before = await lstat(file);
    if (!before || !before.isFile() || before.isSymbolicLink() || row.temp_dev===null || row.temp_ino===null || !same(before,row.temp_dev,row.temp_ino)) return false;
    let data: Awaited<ReturnType<typeof inspectExisting>>;
    try { data=await inspectExisting(file); } catch { return false; }
    const after = await lstat(file);
    return data.exists && data.bytes===row.bytes && data.sha256===row.sha256 && !!after && same(after,row.temp_dev,row.temp_ino);
  }
  async recover(): Promise<void> {
    await this.lock.assertHeld();
    // Only prepared records can authorize a recovery publish. Earlier/unknown orphan parts remain untouched.
    const rows = this.db.prepare("SELECT * FROM intents WHERE status IN ('opening','opened','prepared','settled','conflict') ORDER BY updated_ms").all() as unknown as IntentRow[];
    for (const row of rows) {
      await this.lock.assertHeld();
      if (row.status==="conflict") continue;
      if (row.status==="opening" || row.status==="opened") { this.mark(row,"abandoned"); continue; }
      const final = path.join(this.lock.root,relativePath(row.relative)), temp = path.join(this.lock.root,relativePath(row.temp_relative));
      const parent = path.dirname(final);
      if (path.dirname(temp)!==parent || !/^\.immich-[a-f0-9-]{36}\.part$/.test(path.basename(temp))) throw fail();
      const parentInfo = await lstat(parent);
      if (!parentInfo || !parentInfo.isDirectory() || parentInfo.isSymbolicLink() || !same(parentInfo,row.parent_dev,row.parent_ino) || await fs.realpath(parent)!==parent) {
        if (row.status==="prepared") this.mark(row,"conflict");
        continue;
      }
      // Settled rows have no recovery write; only clean up the exact owned sibling left by a crash, never an unfamiliar file.
      if (row.status==="settled") {
        const leftover = await lstat(temp);
        if (leftover && await this.qualified(temp,row) && await this.qualified(final,row)) await fs.unlink(temp);
        if (!(await lstat(temp))) this.db.prepare("UPDATE intents SET status='cleaned',updated_ms=? WHERE id=? AND status='settled'").run(now(),row.id);
        continue;
      }
      const policy=this.db.prepare("SELECT file_mode,plan_version FROM jobs WHERE id=?").get(row.job_id);
      const mode=policy?.file_mode;
      if(!validOutputFileMode(mode)||(policy?.plan_version!==4&&mode!==PRIVATE_OUTPUT_MODE)) throw fail();
      requireSupportedOutputMode(mode);
      if(mode!==PRIVATE_OUTPUT_MODE&&((parentInfo.mode&0o022)!==0||(process.getuid&&parentInfo.uid!==process.getuid())))throw new OutputFileModeError();
      const finalInfo = await lstat(final), tempInfo = await lstat(temp);
      if (finalInfo && !(await this.qualified(final,row))) { this.mark(row,"conflict"); continue; }
      if (!finalInfo) {
        if (!tempInfo) { this.mark(row,"abandoned"); continue; }
        if (!(await this.qualified(temp,row))) { this.mark(row,"conflict"); continue; }
        await this.lock.assertHeld();
        // Recheck parent and prepared temporary identity immediately before exclusive publication.
        const p=await lstat(parent), t=await lstat(temp);
        if (!p || !t || !same(p,row.parent_dev,row.parent_ino) || row.temp_dev===null || row.temp_ino===null || !same(t,row.temp_dev,row.temp_ino)) { this.mark(row,"conflict"); continue; }
        try { await fs.link(temp,final); }
        catch { this.mark(row,"conflict"); continue; }
      }
      if(mode!==PRIVATE_OUTPUT_MODE){
        if(!(await this.qualified(final,row))||row.temp_dev===null||row.temp_ino===null){this.mark(row,"conflict");continue;}
        const handle=await fs.open(final,constants.O_RDWR|(constants.O_NOFOLLOW??0));
        try {
          await finalizePublishedOutputMode(handle,final,temp,{dev:row.parent_dev,ino:row.parent_ino},{dev:row.temp_dev,ino:row.temp_ino},mode);
        } finally { await handle.close(); }
      }
      const directory = await fs.open(parent,"r");
      try { await directory.sync(); } catch (error) { if (!["EINVAL","ENOTSUP","EBADF"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error; }
      finally { await directory.close(); }
      if (!(await this.qualified(final,row))) { this.mark(row,"conflict"); continue; }
      if(mode!==PRIVATE_OUTPUT_MODE){const finalMode=await lstat(final);if(!finalMode||!same(finalMode,row.temp_dev!,row.temp_ino!)||(finalMode.mode&0o7777)!==mode||finalMode.nlink!==1)throw fail();}
      this.commit(row);
      if (await lstat(temp) && await this.qualified(temp,row)) await fs.unlink(temp);
      if (!(await lstat(temp))) this.db.prepare("UPDATE intents SET status='cleaned',updated_ms=? WHERE id=? AND status='settled'").run(now(),row.id);
    }
    this.transaction(() => {
      this.db.exec("UPDATE items SET status='interrupted',error_code='TRANSFER_INTERRUPTED' WHERE job_id IN (SELECT id FROM jobs WHERE status='running') AND status IN ('planned','transferring')");
      this.db.prepare("UPDATE jobs SET status=CASE WHEN missing_count=0 AND NOT EXISTS(SELECT 1 FROM items WHERE items.job_id=jobs.id AND items.status NOT IN ('committed','local_verified','filtered')) THEN 'complete' ELSE 'interrupted' END,ended_ms=? WHERE status='running'").run(now());
    });
    if (this.db.prepare("SELECT 1 FROM intents WHERE status='conflict' AND acknowledged_ms IS NULL LIMIT 1").get()) throw conflict();
  }
}

export interface ExactResumePlan { jobId:string; limitBytes?:number; fileMode:OutputFileMode; items:PlannedOriginal[] }
export function queryExactResumePlan(db:DatabaseSync,jobId:string):ExactResumePlan{
  const basic=db.prepare("SELECT id,missing_count FROM jobs WHERE id=?").get(jobId);
  if(!basic)throw new AppError("Transfer job not found in this scope.","TRANSFER_JOB_NOT_FOUND");
  const version=Number(db.prepare("PRAGMA user_version").get()?.user_version);
  if(version<3)throw new AppError("Original job policy was not recorded; explicitly start a new selection.","RESUME_POLICY_UNAVAILABLE");
  const job=db.prepare("SELECT plan_version,limit_bytes,missing_count,"+(version>=4?"file_mode":"384 AS file_mode")+" FROM jobs WHERE id=?").get(jobId);
  if(!job||![3,4].includes(Number(job.plan_version))||job.missing_count!==0||Number(job.plan_version)>version)throw new AppError("Original job policy or missing members were not fully recorded; explicitly start a new selection.","RESUME_POLICY_UNAVAILABLE");
  const limitBytes=job.limit_bytes===null?undefined:Number(job.limit_bytes);
  if(limitBytes!==undefined&&(!Number.isSafeInteger(limitBytes)||limitBytes<=0))throw fail();
  const items=db.prepare("SELECT album_id,asset_id,relative,source_identity,expected_size FROM items WHERE job_id=? AND status NOT IN ('committed','local_verified','filtered') ORDER BY album_id,asset_id").all(jobId)
    .map(row=>({albumId:String(row.album_id),assetId:String(row.asset_id),relative:relativePath(String(row.relative)),sourceIdentity:String(row.source_identity),expectedSize:row.expected_size===null?undefined:Number(row.expected_size)}));
  if(items.some(item=>!/^[a-f0-9]{64}$/.test(item.sourceIdentity)||(item.expectedSize!==undefined&&(!Number.isSafeInteger(item.expectedSize)||item.expectedSize<=0))))throw fail();
  const fileMode=job.file_mode;
  if(!validOutputFileMode(fileMode)||(job.plan_version===3&&fileMode!==PRIVATE_OUTPUT_MODE))throw fail();
  requireSupportedOutputMode(fileMode);
  return {jobId,limitBytes,fileMode,items};
}
