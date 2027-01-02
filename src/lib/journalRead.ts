import { formatOutputFileMode, PRIVATE_OUTPUT_MODE, validOutputFileMode } from "./outputFileMode";
import { promises as fs, constants, type Stats } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { runtimeStateDirectory } from "../config/runtime";
import { acquireDestinationLock, type DestinationLock } from "./destinationLock";
import { AppError } from "./errors";
import { TRANSFER_JOURNAL_APPLICATION_ID, queryExactResumePlan } from "./transferState";
import { cancellationToken, setupSignalHandlers } from "./cancellation";
import { inspectExisting } from "./transferPaths";

export interface ReadContext { db: DatabaseSync; lock: DestinationLock; pendingWal: boolean; legacyLedgerPresent:boolean }
interface Page { limit: number; offset: number }
const unknown = () => new AppError("Transfer history unavailable; scope or local state could not be safely read", "TRANSFER_STATE");
async function stat(file: string): Promise<Stats | undefined> {
  try { return await fs.lstat(file); } catch (error) { if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined; throw error; }
}
function assertPrivate(info: Stats, directory=false): void {
  if (!(directory?info.isDirectory():info.isFile()) || info.isSymbolicLink() || (!directory && info.nlink !== 1) ||
    (process.platform !== "win32" && ((info.mode & 0o077) !== 0 || (process.getuid && process.getuid() !== info.uid)))) throw unknown();
}
function relativePath(s: string): string {
  if (path.isAbsolute(s) || s.split(path.sep).length !== 2 || s.split(path.sep).some(p => !p || [".",".."].includes(p) || /[\\/\u0000]/.test(p))) throw unknown();
  return s;
}
function count(db: DatabaseSync, query: string, ...params: string[]): number {
  return Number(db.prepare(query).get(...params)?.n ?? 0);
}

async function legacyLedgerPresent():Promise<boolean>{
  const dir=runtimeStateDirectory();
  const directory=await stat(dir);if(!directory)return false;
  assertPrivate(directory,true);if(await fs.realpath(dir)!==dir)throw unknown();
  const legacy=await stat(path.join(dir,"downloads.db"));if(!legacy)return false;
  assertPrivate(legacy);return true;
}

export async function withReadJournal<T>(outputDir: string, fn: (context: ReadContext) => Promise<T> | T): Promise<T | undefined> {
  const dir=runtimeStateDirectory(), file=path.join(dir,"transfer-journal.sqlite");
  const directory=await stat(dir);
  if (!directory) return undefined;
  assertPrivate(directory,true);
  if(await fs.realpath(dir)!==dir) throw unknown();
  const initial=await stat(file);
  if(!initial) return undefined;
  assertPrivate(initial);
  const controller=new AbortController(), unsubscribe=cancellationToken.onCancel(()=>controller.abort());
  if(cancellationToken.isCancelled()) controller.abort();
  let lock: DestinationLock | undefined, db: DatabaseSync | undefined, scratch: string | undefined;
  try {
    lock=await acquireDestinationLock(outputDir,{existingOnly:true,signal:controller.signal});
    const current=await stat(file);
    if(!current)throw unknown();
    assertPrivate(current);
    if(current.dev!==initial.dev||current.ino!==initial.ino)throw unknown();
    for(const suffix of ["-wal","-shm","-journal"]){const info=await stat(file+suffix);if(info)assertPrivate(info);}
    const wal=await stat(file+"-wal"), rogue=await stat(file+"-journal");
    if(rogue)throw unknown();
    const pendingWal=!!wal && wal.size>0;
    if(pendingWal){
      // Immutable would silently ignore uncheckpointed WAL. Read an isolated consistent DB+WAL copy
      // under the existing destination lock; SQLite may only mutate that private temporary copy.
      scratch=await fs.mkdtemp(path.join(await fs.realpath(tmpdir()),"immich-journal-read-"));
      const target=path.join(scratch,"snapshot.sqlite");
      await fs.copyFile(file,target,constants.COPYFILE_EXCL);
      await fs.copyFile(file+"-wal",target+"-wal",constants.COPYFILE_EXCL);
      await lock.assertHeld();
      db=new DatabaseSync(target);
    }else{
      // Normal SQLite read-only WAL open can create source sidecars. Immutable is safe under the lock.
      db=new DatabaseSync(pathToFileURL(file).href+"?immutable=1",{readOnly:true});
    }
    db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=1000");
    if(db.prepare("PRAGMA application_id").get()?.application_id!==TRANSFER_JOURNAL_APPLICATION_ID || ![1,2,3,4].includes(Number(db.prepare("PRAGMA user_version").get()?.user_version)))throw unknown();
    const scope=db.prepare("SELECT root,scope_id FROM scope WHERE id=1").get();
    if(scope?.root!==lock.root||scope?.scope_id!==path.basename(dir))throw unknown();
    return await fn({db,lock,pendingWal,legacyLedgerPresent:await legacyLedgerPresent()});
  } finally {
    unsubscribe();
    try {db?.close();} finally {try{if(scratch)await fs.rm(scratch,{recursive:true,force:true});}finally{lock?.release();}}
  }
}
function jobFrom(db: DatabaseSync, row: Record<string,unknown>) {
  const fileMode=row.file_mode??PRIVATE_OUTPUT_MODE;
  if(!validOutputFileMode(fileMode))throw unknown();
  const itemRows=db.prepare("SELECT status,COUNT(*) AS n FROM items WHERE job_id=? GROUP BY status").all(String(row.id));
  const items=Object.fromEntries(itemRows.map(r=>[String(r.status),Number(r.n)]));
  return {id:String(row.id),status:row.status==="running"?"interrupted-pending-recovery":String(row.status),
    startedAt:new Date(Number(row.started_ms)).toISOString(),endedAt:row.ended_ms===null?null:new Date(Number(row.ended_ms)).toISOString(),
    selectedAlbums:Number(row.selected_albums),planned:Number(row.planned_count),missingMembership:Number(row.missing_count),mode:row.resumed_from?"resume-job":String(row.mode),resumedFrom:row.resumed_from??null,limitBytes:row.limit_bytes??null,planVersion:row.plan_version??2,fileMode:formatOutputFileMode(fileMode),items};
}
const emptyStatus = {state:"empty", connection:"not-checked", latestJob:null, jobs:0, proofs:{localOnly:0,remoteVerified:0}, unresolvedIntents:0, unresolvedItems:0, conflicts:0, blockedConflicts:0};
function unresolvedItems(db: DatabaseSync, albumId?: string) {
  return count(db,`SELECT COUNT(*) n FROM (
    SELECT items.status,row_number() OVER(PARTITION BY album_id,asset_id ORDER BY jobs.started_ms DESC,items.rowid DESC) ordinal
    FROM items JOIN jobs ON jobs.id=items.job_id ${albumId?"WHERE album_id=?":""})
    WHERE ordinal=1 AND status IN ('planned','transferring','failed','interrupted','conflict')`,...(albumId?[albumId]:[]));
}
export async function transferStatus(outputDir: string) {
  const status=await withReadJournal(outputDir,({db,pendingWal,legacyLedgerPresent})=>{
    const latest=db.prepare("SELECT * FROM jobs ORDER BY started_ms DESC,rowid DESC LIMIT 1").get();
    return {state:"available",connection:"not-checked",pendingWal,legacyLedgerPresent,latestJob:latest?jobFrom(db,latest):null,
      jobs:count(db,"SELECT COUNT(*) n FROM jobs"),unresolvedItems:unresolvedItems(db),
      importedLegacyRecords:Number(db.prepare("PRAGMA user_version").get()?.user_version)>=2?count(db,"SELECT COUNT(*) n FROM legacy_records"):0,
      proofs:{localOnly:count(db,"SELECT COUNT(*) n FROM proofs WHERE verification='local-only'"),remoteVerified:count(db,"SELECT COUNT(*) n FROM proofs WHERE verification='remote-verified'")},
      unresolvedIntents:count(db,"SELECT COUNT(*) n FROM intents WHERE status IN ('opening','opened','prepared','settled')"),
      conflicts:count(db,"SELECT COUNT(*) n FROM intents WHERE status='conflict'"),
      blockedConflicts:count(db,"SELECT COUNT(*) n FROM intents WHERE status='conflict'"+(Number(db.prepare("PRAGMA user_version").get()?.user_version)>=3?" AND acknowledged_ms IS NULL":"")),
      note:"Stored proofs are historical until verified against current local bytes. Server not checked."};
  });
  if(status)return status;
  const legacy=await legacyLedgerPresent();
  return {...emptyStatus,state:legacy?"legacy-unmigrated":"empty",legacyLedgerPresent:legacy};
}
export async function transferHistory(outputDir: string, jobId: string|undefined, page: Page) {
  if(!Number.isInteger(page.limit)||page.limit<1||page.limit>100||!Number.isInteger(page.offset)||page.offset<0||page.offset>1_000_000)throw new AppError("Invalid history pagination","VALIDATION_ERROR");
  const history=await withReadJournal(outputDir,({db,pendingWal,legacyLedgerPresent})=>{
    if(jobId){
      const job=db.prepare("SELECT * FROM jobs WHERE id=?").get(jobId);
      if(!job)throw new AppError("Job not found in the selected transfer scope", "TRANSFER_JOB_NOT_FOUND");
      const total=count(db,"SELECT COUNT(*) n FROM items WHERE job_id=?",jobId);
      const items=db.prepare("SELECT album_id,asset_id,relative,status,error_code FROM items WHERE job_id=? ORDER BY album_id,asset_id LIMIT ? OFFSET ?").all(jobId,page.limit,page.offset)
        .map(r=>({albumId:r.album_id,assetId:r.asset_id,path:relativePath(String(r.relative)),status:r.status,errorCode:r.error_code}));
      return {state:"available",pendingWal,legacyLedgerPresent,job:jobFrom(db,job),total,limit:page.limit,offset:page.offset,items};
    }
    const total=count(db,"SELECT COUNT(*) n FROM jobs");
    const jobs=db.prepare("SELECT * FROM jobs ORDER BY started_ms DESC,rowid DESC LIMIT ? OFFSET ?").all(page.limit,page.offset).map(r=>jobFrom(db,r));
    return {state:"available",pendingWal,legacyLedgerPresent,total,limit:page.limit,offset:page.offset,jobs};
  });
  if(!history&&jobId)throw new AppError("Job not found in the selected transfer scope","TRANSFER_JOB_NOT_FOUND");
  if(history)return history;
  const legacy=await legacyLedgerPresent();
  return {state:legacy?"legacy-unmigrated":"empty",legacyLedgerPresent:legacy,total:0,limit:page.limit,offset:page.offset,jobs:[]};
}

export interface VerificationReport {
  state:"checked"|"no-proofs"; total:number; verifiedLocal:number; historicalRemoteVerified:number;
  missing:number; changed:number; unsafe:number; unresolvedIntents:number; unresolvedItems:number; conflicts:number; importedLegacyRecords:number;
  issues:{albumId:string;assetId:string;path:string;reason:string}[];
  issuesTruncated:boolean; legacyLedgerPresent:boolean; connection:"not-checked";
}
export class JournalIntegrityError extends AppError {
  constructor(readonly report: VerificationReport){super("Local verification found absent, changed, unsafe or unresolved originals", "INTEGRITY_ERROR");}
}
const newReport = ():VerificationReport => ({state:"no-proofs",total:0,verifiedLocal:0,historicalRemoteVerified:0,missing:0,changed:0,unsafe:0,unresolvedIntents:0,unresolvedItems:0,conflicts:0,importedLegacyRecords:0,issues:[],issuesTruncated:false,legacyLedgerPresent:false,connection:"not-checked"});

export async function verifyTransferProofs(outputDir:string, albumId?:string, onProgress?: (current: number, total: number) => void):Promise<VerificationReport>{
  setupSignalHandlers();
  const report=(await withReadJournal(outputDir,async({db,lock,legacyLedgerPresent})=>{
    const result=newReport();result.legacyLedgerPresent=legacyLedgerPresent;
    const condition=albumId?" WHERE album_id=?":"";
    const args=albumId?[albumId]:[];
    result.total=count(db,"SELECT COUNT(*) n FROM proofs"+condition,...args);
    result.unresolvedItems=unresolvedItems(db,albumId);
    result.importedLegacyRecords=Number(db.prepare("PRAGMA user_version").get()?.user_version)>=2?count(db,"SELECT COUNT(*) n FROM legacy_records"+condition,...args):0;
    result.unresolvedIntents=count(db,"SELECT COUNT(*) n FROM intents WHERE status IN ('opening','opened','prepared','settled')"+(albumId?" AND album_id=?":""),...args);
    result.conflicts=count(db,"SELECT COUNT(*) n FROM intents WHERE status='conflict'"+(Number(db.prepare("PRAGMA user_version").get()?.user_version)>=3?" AND acknowledged_ms IS NULL":"")+(albumId?" AND album_id=?":""),...args);
    if(!result.total)return result;
    result.state="checked";
    let checked = 0;
    const controller=new AbortController(),unsubscribe=cancellationToken.onCancel(()=>controller.abort());
    if(cancellationToken.isCancelled())controller.abort();
    try{
      for(const row of db.prepare("SELECT album_id,asset_id,relative,bytes,sha256,verification FROM proofs"+condition+" ORDER BY album_id,asset_id").iterate(...args)){
        cancellationToken.throwIfCancelled();
        await lock.assertHeld();
        const rel=relativePath(String(row.relative)),file=path.join(lock.root,rel);
        let reason:"missing"|"changed"|"unsafe"|undefined;
        try{
          const parent=await stat(path.dirname(file));
          if(!parent)reason="missing";
          else if(!parent.isDirectory()||parent.isSymbolicLink()||await fs.realpath(path.dirname(file))!==path.dirname(file))reason="unsafe";
          else {
            const existing=await inspectExisting(file,controller.signal);
            if(!existing.exists)reason="missing";
            else if(existing.bytes!==row.bytes||existing.sha256!==row.sha256)reason="changed";
          }
        }catch{cancellationToken.throwIfCancelled();reason="unsafe";}
        if(reason){
          result[reason]++;
          if(result.issues.length<100)result.issues.push({albumId:String(row.album_id),assetId:String(row.asset_id),path:rel,reason});
          else result.issuesTruncated=true;
        }else{
          result.verifiedLocal++;
          if(row.verification==="remote-verified")result.historicalRemoteVerified++;
        }
        checked++;
        try { onProgress?.(checked, result.total); } catch { /* Reporting must not affect verification. */ }
      }
    }finally{unsubscribe();}
    return result;
  }))??{...newReport(),legacyLedgerPresent:await legacyLedgerPresent()};
  if(report.state==="no-proofs"||report.missing||report.changed||report.unsafe||report.unresolvedIntents||report.unresolvedItems||report.conflicts)throw new JournalIntegrityError(report);
  return report;
}

export async function exactResumeSelection(outputDir:string,jobId:string){
  const plan=await withReadJournal(outputDir,({db})=>queryExactResumePlan(db,jobId));
  if(!plan)throw new AppError("Transfer job not found in this scope.","TRANSFER_JOB_NOT_FOUND");
  return {albumIds:[...new Set(plan.items.map(item=>item.albumId))],planned:plan.items.length,fileMode:plan.fileMode};
}
