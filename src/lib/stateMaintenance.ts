import { createHash, randomUUID } from "node:crypto";
import { constants, promises as fs, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync, backup } from "node:sqlite";
import { AppError, ConfigurationError } from "./errors";
import { runtimeStateDirectory } from "../config/runtime";
import { ensurePrivateDirectory } from "../config/privateFiles";
import { resolveAppPaths } from "../config/paths";
import { acquireDestinationLock } from "./destinationLock";
import { TransferState, TRANSFER_JOURNAL_APPLICATION_ID, type LegacyHistoryRecord } from "./transferState";
import { withReadJournal } from "./journalRead";

const MAX_SOURCE_BYTES=512*1024*1024, MAX_LEGACY_RECORDS=250_000;
const unsafe=()=>new AppError("State source, destination or schema cannot be safely verified","STATE_UNSAFE");
const sidecars=async(file:string)=>{for(const suffix of ["-wal","-shm","-journal"])if(await stat(file+suffix))throw new AppError("An SQLite sidecar exists. Use a closed, checkpointed snapshot; no files changed.","STATE_SIDECAR_PRESENT");};
const digest=(value:string)=>createHash("sha256").update(value).digest("hex");
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
async function stat(file:string){try{return await fs.lstat(file);}catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return undefined;throw error;}}
function safeFile(info:Stats){
  if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1||info.size<=0||info.size>MAX_SOURCE_BYTES||
    (process.platform!=="win32"&&((info.mode&0o077)!==0||(process.getuid&&process.getuid()!==info.uid))))throw unsafe();
}
function safeDirectory(info:Stats){
  if(!info.isDirectory()||info.isSymbolicLink()||(process.platform!=="win32"&&((info.mode&0o022)!==0||(process.getuid&&process.getuid()!==info.uid))))throw unsafe();
}
function sameFile(a:Stats,b:Stats){return a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeMs===b.mtimeMs&&a.ctimeMs===b.ctimeMs;}
function explicitPath(value:string):string{
  if(!path.isAbsolute(value)||path.resolve(value)===path.parse(value).root)throw new ConfigurationError("Use an explicit absolute file path.");
  return path.resolve(value);
}
interface Snapshot { path:string; hash:string; sourceInfo:Stats; dispose():Promise<void> }
async function offlineSnapshot(input:string):Promise<Snapshot>{
  const source=explicitPath(input);
  const initial=await stat(source);if(!initial)throw unsafe();safeFile(initial);
  if(await fs.realpath(source)!==source)throw unsafe();
  // No attempt to mutate/checkpoint or guess consistency of an external SQLite WAL.
  await sidecars(source);
  const dir=await fs.mkdtemp(path.join(await fs.realpath(tmpdir()),"immich-state-source-"));
  const target=path.join(dir,"snapshot.sqlite");
  let inputHandle:Awaited<ReturnType<typeof fs.open>>|undefined,outputHandle:Awaited<ReturnType<typeof fs.open>>|undefined;
  try{
    inputHandle=await fs.open(source,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
    if(!sameFile(initial,await inputHandle.stat()))throw unsafe();
    outputHandle=await fs.open(target,"wx",0o600);
    const hash=createHash("sha256");let total=0;
    for await(const chunk of inputHandle.createReadStream({autoClose:false})){
      total+=chunk.length;if(total>MAX_SOURCE_BYTES)throw unsafe();hash.update(chunk);
      let offset=0;while(offset<chunk.length){const written=(await outputHandle.write(chunk,offset,chunk.length-offset)).bytesWritten;if(!written)throw unsafe();offset+=written;}
    }
    await outputHandle.sync();
    const named=await stat(source);
    if(total!==initial.size||!sameFile(initial,await inputHandle.stat())||!named||!sameFile(initial,named))throw unsafe();
    await sidecars(source);
    await inputHandle.close();inputHandle=undefined;await outputHandle.close();outputHandle=undefined;
    return {path:target,hash:hash.digest("hex"),sourceInfo:initial,dispose:()=>fs.rm(dir,{recursive:true,force:true})};
  }catch(error){try{await inputHandle?.close();}finally{try{await outputHandle?.close();}finally{await fs.rm(dir,{recursive:true,force:true});}}throw error;}
}
function immutable(file:string):DatabaseSync{
  const db=new DatabaseSync(pathToFileURL(file).href+"?immutable=1",{readOnly:true});
  try{db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;");return db;}catch(error){db.close();throw error;}
}
function checkIntegrity(db:DatabaseSync){
  const checks=db.prepare("PRAGMA integrity_check").all();
  if(checks.length!==1||checks[0]?.integrity_check!=="ok"||db.prepare("PRAGMA foreign_key_check").all().length)throw unsafe();
}
interface Scope { root:string; id:string }
function validateJournal(db:DatabaseSync,scope:Scope){
  if(db.prepare("PRAGMA application_id").get()?.application_id!==TRANSFER_JOURNAL_APPLICATION_ID||
    ![1,2,3,4].includes(Number(db.prepare("PRAGMA user_version").get()?.user_version)))throw unsafe();
  const row=db.prepare("SELECT root,scope_id FROM scope WHERE id=1").get();
  if(row?.root!==scope.root||row?.scope_id!==scope.id)throw new AppError("Backup belongs to a different profile, credential or destination scope.","STATE_SCOPE_MISMATCH");
  const version=Number(db.prepare("PRAGMA user_version").get()?.user_version);
  const expected:Record<string,string[]> = {
    scope:["id","root","scope_id"],
    jobs:["id","started_ms","ended_ms","status","selected_albums","planned_count","missing_count","mode"],
    items:["job_id","album_id","asset_id","relative","source_identity","status","error_code","updated_ms"],
    intents:["id","job_id","album_id","asset_id","relative","temp_relative","parent_dev","parent_ino","temp_dev","temp_ino","bytes","sha256","verification","status","updated_ms"],
    proofs:["album_id","asset_id","relative","source_identity","bytes","sha256","verification","intent_id","verified_ms"],
  };
  if(version>=2){expected.legacy_imports=["source_hash","imported_ms","total"];expected.legacy_records=["source_hash","album_id","asset_id","reported_status","reported_ms"];}
  if(version>=3){expected.jobs.push("plan_version","limit_bytes","resumed_from");expected.items.push("expected_size");expected.intents.push("acknowledged_ms");}
  if(version>=4)expected.jobs.push("file_mode");
  const tables=db.prepare("SELECT name,type,sql FROM sqlite_master WHERE type IN ('table','view','trigger') AND name NOT LIKE 'sqlite_%'").all();
  if(tables.length!==Object.keys(expected).length)throw unsafe();
  for(const table of tables){
    const name=String(table.name);
    if(table.type!=="table"||!Object.hasOwn(expected,name)||!String(table.sql).toUpperCase().startsWith("CREATE TABLE "))throw unsafe();
    const columns=db.prepare("PRAGMA table_xinfo("+name+")").all();
    if(columns.some(row=>row.hidden!==0)||JSON.stringify(columns.map(row=>row.name))!==JSON.stringify(expected[name]))throw unsafe();
  }
  if(db.prepare("SELECT 1 FROM proofs WHERE bytes<=0 OR length(sha256)<>64 OR verification NOT IN ('local-only','remote-verified') LIMIT 1").get())throw unsafe();
  if(version>=4&&db.prepare("SELECT 1 FROM jobs WHERE file_mode NOT IN (384,416,420) OR (plan_version<4 AND file_mode<>384) LIMIT 1").get())throw unsafe();
  checkIntegrity(db);
}
function validateSnapshot(file:string,scope:Scope){const db=immutable(file);try{validateJournal(db,scope);}finally{db.close();}}
async function scopeFor(output:string):Promise<Scope>{
  const requested=path.resolve(output),info=await stat(requested);if(!info)throw new AppError("The existing destination is unavailable.","DESTINATION_UNAVAILABLE");
  safeDirectory(info);
  const root=await fs.realpath(requested);if(root===path.parse(root).root)throw unsafe();
  const id=path.basename(runtimeStateDirectory());if(!/^v2-[a-f0-9]{64}$/.test(id))throw unsafe();
  return {root,id};
}
function scopeId():string{return path.basename(runtimeStateDirectory());}
async function syncDirectory(dir:string){
  const handle=await fs.open(dir,"r");try{await handle.sync();}catch(error){if(!["EINVAL","ENOTSUP","EBADF"].includes((error as NodeJS.ErrnoException).code??""))throw error;}finally{await handle.close();}
}
async function syncFile(file:string){const handle=await fs.open(file,"r");try{await handle.sync();}finally{await handle.close();}}
async function publishBackup(output:string,scope:Scope,produce:(file:string)=>Promise<unknown>){
  const target=explicitPath(output),parent=path.dirname(target),parentInfo=await stat(parent);
  // Backup must be independent of application config/state/cache, not an active journal or WAL alias.
  for(const appPath of Object.values(resolveAppPaths())){
    const relative=path.relative(path.resolve(appPath),target);
    if(relative===""||(!path.isAbsolute(relative)&&relative!==".."&&!relative.startsWith(".."+path.sep)))throw unsafe();
  }
  if(!parentInfo||await fs.realpath(parent)!==parent)throw unsafe();safeDirectory(parentInfo);
  const candidate=await stat(target);if(candidate)throw new AppError("Backup path already exists; nothing overwritten.","STATE_DESTINATION_EXISTS");
  const scratch=await fs.mkdtemp(path.join(parent,".immich-backup-"));
  const staged=path.join(scratch,"snapshot.sqlite");
  try{
    await produce(staged);await fs.chmod(staged,0o600);
    const info=await stat(staged);if(!info)throw unsafe();safeFile(info);await sidecars(staged);
    validateSnapshot(staged,scope);await syncFile(staged);
    const current=await stat(parent);
    if(!current||current.dev!==parentInfo.dev||current.ino!==parentInfo.ino)throw unsafe();
    await fs.link(staged,target);await syncDirectory(parent);
    return {path:target,bytes:(await fs.stat(target)).size,verified:true,scope:"exact"};
  }finally{await fs.rm(scratch,{recursive:true,force:true});}
}
function requirePlan(yes:boolean|undefined,expected:string|undefined,actual:string){
  if(!yes||expected!==actual)throw new ConfigurationError("An unchanged preview plan hash and explicit --yes are required; no source/media changed.");
}
function parseLegacy(snapshot:Snapshot):LegacyHistoryRecord[]{
  const db=immutable(snapshot.path);
  try{
    checkIntegrity(db);
    const tables=db.prepare("SELECT name,type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%'").all();
    if(tables.length!==1||tables[0]?.name!=="downloads"||tables[0]?.type!=="table")throw unsafe();
    const columns=db.prepare("PRAGMA table_xinfo(downloads)").all();
    if(columns.some(row=>row.hidden!==0)||!["asset_id","album_id","status","downloaded_at"].every(name=>columns.some(row=>row.name===name)))throw unsafe();
    const pk=columns.filter(row=>Number(row.pk)>0).sort((a,b)=>Number(a.pk)-Number(b.pk)).map(row=>row.name);
    if(!(pk.length===1&&pk[0]==="asset_id")&&!(pk.length===2&&pk.includes("asset_id")&&pk.includes("album_id")))throw unsafe();
    const total=Number(db.prepare("SELECT COUNT(*) n FROM downloads").get()?.n);
    if(!Number.isSafeInteger(total)||total>MAX_LEGACY_RECORDS)throw unsafe();
    const records:LegacyHistoryRecord[]=[];
    for(const row of db.prepare("SELECT asset_id,album_id,status,downloaded_at FROM downloads ORDER BY album_id,asset_id").iterate()){
      const {asset_id,album_id,status,downloaded_at}=row;
      if(typeof asset_id!=="string"||typeof album_id!=="string"||!uuid.test(asset_id)||!uuid.test(album_id)||!(status==="downloaded"||status==="failed"||status==="skip"))throw unsafe();
      let reportedAt:number|null=null;
      if(typeof downloaded_at==="string"){
        const normalized=/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(downloaded_at)?downloaded_at.replace(" ","T")+"Z":downloaded_at;
        if(/Z$|[+-]\d\d:\d\d$/.test(normalized)){const n=Date.parse(normalized);if(Number.isFinite(n))reportedAt=n;}
      }
      records.push({assetId:asset_id.toLowerCase(),albumId:album_id.toLowerCase(),status,reportedAt});
    }
    if(new Set(records.map(record=>record.albumId+"/"+record.assetId)).size!==records.length)throw unsafe();
    return records;
  }finally{db.close();}
}
interface PlanOptions { apply?:boolean; yes?:boolean; planHash?:string }
export async function migrateLegacyState(output:string,source:string,options:PlanOptions){
  const snapshot=await offlineSnapshot(source);
  try{
    const records=parseLegacy(snapshot);
    const counts={downloaded:0,failed:0,skip:0};for(const r of records)counts[r.status]++;
    const planHash=digest(JSON.stringify(["legacy-history-v1",scopeId(),snapshot.hash,counts]));
    const plan={planHash,records:records.length,reported:counts,verification:"unverified-legacy",mediaChanged:false,credentialsImported:false};
    if(!options.apply)return {...plan,state:"preview"};
    requirePlan(options.yes,options.planHash,planHash);
    const lock=await acquireDestinationLock(output);
    let state:TransferState|undefined;
    try{state=await TransferState.open(lock);return {...plan,state:"imported",...(await state.importLegacy(snapshot.hash,records))};}
    finally{try{state?.close();}finally{lock.release();}}
  }finally{await snapshot.dispose();}
}
export async function backupTransferState(output:string,destination:string){
  const result=await withReadJournal(output,async({db,lock})=>{
    const scope={root:lock.root,id:scopeId()};
    await lock.assertHeld();
    return publishBackup(destination,scope,async file=>{await backup(db,file);await lock.assertHeld();});
  });
  if(!result)throw new AppError("No scoped transfer journal is available to back up.","TRANSFER_STATE");
  return result;
}

export async function restoreTransferState(output:string,source:string,options:PlanOptions&{preBackup?:string}){
  const scope=await scopeFor(output), target=path.join(runtimeStateDirectory(),"transfer-journal.sqlite");
  if(explicitPath(source)===target)throw unsafe();
  const snapshot=await offlineSnapshot(source);
  try{
    validateSnapshot(snapshot.path,scope);
    const compute=async()=>{
      const current=await stat(target);
      if(!current){await sidecars(target);return {before:null,snapshot:null};}
      const copy=await offlineSnapshot(target);
      try{validateSnapshot(copy.path,scope);return {before:copy.hash,snapshot:copy};}
      catch(error){await copy.dispose();throw error;}
    };
    const previewLock=(await stat(target))?await acquireDestinationLock(output,{existingOnly:true}):undefined;
    let preview:{before:string|null;snapshot:Snapshot|null};
    try{preview=await compute();}finally{previewLock?.release();}
    const planHash=digest(JSON.stringify(["restore-v1",scope.id,scope.root,snapshot.hash,preview.before]));
    await preview.snapshot?.dispose();
    const plan={planHash,replacesExisting:preview.before!==null,scope:"exact",mediaChanged:false,requiresReverify:true};
    if(!options.apply)return {...plan,state:"preview"};
    requirePlan(options.yes,options.planHash,planHash);
    if(preview.before!==null&&!options.preBackup)throw new ConfigurationError("A new absolute --pre-backup path is required before replacing an existing journal.");
    const lock=await acquireDestinationLock(output);
    let prior:Snapshot|null=null;
    const dir=path.dirname(target),stage=path.join(dir,".restore-"+randomUUID()+".part");
    let staged=false;
    try{
      if(lock.root!==scope.root)throw unsafe();
      const current=await compute();prior=current.snapshot;
      if(current.before!==preview.before)throw new AppError("State changed after the restore preview; run preview again.","STATE_PLAN_CHANGED");
      let preBackup:null|Awaited<ReturnType<typeof publishBackup>>=null;
      if(prior){
        const before=prior;
        preBackup=await publishBackup(options.preBackup!,scope,file=>fs.copyFile(before.path,file,constants.COPYFILE_EXCL));
      }
      ensurePrivateDirectory(dir);
      await fs.copyFile(snapshot.path,stage,constants.COPYFILE_EXCL);staged=true;
      await fs.chmod(stage,0o600);validateSnapshot(stage,scope);await syncFile(stage);
      await lock.assertHeld();await sidecars(target);
      // Existing journal stays intact until pre-backup and source validation are both complete.
      if(prior){
        const currentInfo=await stat(target);if(!currentInfo||!sameFile(prior.sourceInfo,currentInfo))throw new AppError("State changed after the restore preview; run preview again.","STATE_PLAN_CHANGED");
        await fs.rename(stage,target);staged=false;
      }
      else{await fs.link(stage,target);}
      await syncDirectory(dir);
      return {...plan,state:"restored",preBackup};
    }finally{
      try{if(staged)await fs.unlink(stage);}
      finally{try{await prior?.dispose();}finally{lock.release();}}
    }
  }finally{await snapshot.dispose();}
}

export async function listLegacyImports(output:string,sourceHash:string|undefined,limit:number,offset:number){
  if(!Number.isSafeInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(offset)||offset<0||offset>1_000_000||
    (sourceHash!==undefined&&!/^[a-f0-9]{64}$/.test(sourceHash)))throw new ConfigurationError("Invalid legacy import selection or pagination.");
  const result=await withReadJournal(output,({db})=>{
    if(Number(db.prepare("PRAGMA user_version").get()?.user_version)<2)return undefined;
    if(sourceHash){
      const imported=db.prepare("SELECT imported_ms,total FROM legacy_imports WHERE source_hash=?").get(sourceHash);
      if(!imported)throw new AppError("Legacy import not found in this scope.","STATE_IMPORT_NOT_FOUND");
      const records=db.prepare("SELECT album_id,asset_id,reported_status,reported_ms FROM legacy_records WHERE source_hash=? ORDER BY album_id,asset_id LIMIT ? OFFSET ?").all(sourceHash,limit,offset);
      return {sourceHash,total:imported.total,importedAt:new Date(Number(imported.imported_ms)).toISOString(),verification:"unverified-legacy",limit,offset,
        records:records.map(r=>({albumId:r.album_id,assetId:r.asset_id,reportedStatus:r.reported_status,reportedAt:r.reported_ms===null?null:new Date(Number(r.reported_ms)).toISOString()}))};
    }
    const imports=db.prepare("SELECT source_hash,imported_ms,total FROM legacy_imports ORDER BY imported_ms DESC,rowid DESC LIMIT ? OFFSET ?").all(limit,offset);
    return {total:Number(db.prepare("SELECT COUNT(*) n FROM legacy_imports").get()?.n),verification:"unverified-legacy",limit,offset,
      imports:imports.map(r=>({sourceHash:r.source_hash,importedAt:new Date(Number(r.imported_ms)).toISOString(),records:r.total}))};
  });
  if(!result&&sourceHash)throw new AppError("Legacy import not found in this scope.","STATE_IMPORT_NOT_FOUND");
  return result??{total:0,verification:"unverified-legacy",limit,offset,imports:[]};
}

export async function resetTransferState(output:string,options:PlanOptions&{backupTo?:string}){
  const target=path.join(runtimeStateDirectory(),"transfer-journal.sqlite");
  if(!(await stat(target))){await sidecars(target);return {state:"empty",mediaChanged:false,credentialsChanged:false};}
  const scope=await scopeFor(output);
  const lock=await acquireDestinationLock(output,{existingOnly:true});
  let snapshot:Snapshot|undefined;
  try{
    snapshot=await offlineSnapshot(target);
    validateSnapshot(snapshot.path,scope);
    const db=immutable(snapshot.path);
    let details;
    try{details={jobs:Number(db.prepare("SELECT COUNT(*) n FROM jobs").get()?.n),proofs:Number(db.prepare("SELECT COUNT(*) n FROM proofs").get()?.n),
      unresolvedIntents:Number(db.prepare("SELECT COUNT(*) n FROM intents WHERE status IN ('opening','opened','prepared','settled','conflict')").get()?.n),
      legacyRecords:Number(db.prepare("PRAGMA user_version").get()?.user_version)>=2?Number(db.prepare("SELECT COUNT(*) n FROM legacy_records").get()?.n):0};}
    finally{db.close();}
    const planHash=digest(JSON.stringify(["reset-v1",scope.id,scope.root,snapshot.hash]));
    const plan={planHash,...details,mediaChanged:false,credentialsChanged:false,existingFilesBecomeUnverified:true};
    if(!options.apply)return {...plan,state:"preview"};
    requirePlan(options.yes,options.planHash,planHash);
    if(!options.backupTo)throw new ConfigurationError("A separate new absolute --backup-to path is required.");
    const prior=snapshot;
    const backupResult=await publishBackup(options.backupTo,scope,file=>fs.copyFile(prior.path,file,constants.COPYFILE_EXCL));
    await lock.assertHeld();await sidecars(target);
    const current=await stat(target);if(!current||!sameFile(prior.sourceInfo,current))throw new AppError("State changed after reset preview.","STATE_PLAN_CHANGED");
    // Exclusive private archive directory makes the atomic rename no-clobber, without a
    // hard-link/unlink crash window that would leave the active database multiply linked.
    const archive=await fs.mkdtemp(path.join(path.dirname(target),".reset-"));
    await fs.rename(target,path.join(archive,"transfer-journal.sqlite"));
    await syncDirectory(archive);await syncDirectory(path.dirname(target));
    return {...plan,state:"reset",backup:backupResult,archiveRetained:true};
  }finally{try{await snapshot?.dispose();}finally{lock.release();}}
}
type ConflictView = {id:string;jobId:string;albumId:string;assetId:string;path:string;updatedMs:number;acknowledgedMs:number|null};
function conflictRows(db:DatabaseSync,id:string|undefined,limit=20,offset=0):ConflictView[]{
  const column=Number(db.prepare("PRAGMA user_version").get()?.user_version)>=3?"acknowledged_ms":"NULL AS acknowledged_ms";
  const sql="SELECT id,job_id,album_id,asset_id,relative,updated_ms,"+column+" FROM intents WHERE status='conflict'"+(id?" AND id=?":"")+" ORDER BY updated_ms DESC,id LIMIT ? OFFSET ?";
  const rows=db.prepare(sql).all(...(id?[id]:[]),limit,offset);
  return rows.map(r=>({id:String(r.id),jobId:String(r.job_id),albumId:String(r.album_id),assetId:String(r.asset_id),path:String(r.relative),updatedMs:Number(r.updated_ms),acknowledgedMs:r.acknowledged_ms===null?null:Number(r.acknowledged_ms)}));
}
export async function listTransferConflicts(output:string,limit:number,offset:number){
  if(!Number.isSafeInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(offset)||offset<0||offset>1_000_000)throw new ConfigurationError("Invalid conflict pagination.");
  return await withReadJournal(output,({db})=>({total:Number(db.prepare("SELECT COUNT(*) n FROM intents WHERE status='conflict'").get()?.n),limit,offset,conflicts:conflictRows(db,undefined,limit,offset)}))??{total:0,limit,offset,conflicts:[]};
}
export async function acknowledgeTransferConflict(output:string,id:string,options:PlanOptions){
  if(!uuid.test(id))throw new ConfigurationError("A valid conflict intent UUID is required.");
  const row=await withReadJournal(output,({db})=>conflictRows(db,id,1)[0]);
  if(!row)throw new AppError("Conflict not found in the selected scope.","STATE_CONFLICT_NOT_FOUND");
  const planHash=digest(JSON.stringify(["acknowledge-conflict-v1",scopeId(),row]));
  const plan={planHash,conflict:row,mediaChanged:false,proofAdopted:false,stillUnverified:true};
  if(!options.apply)return {...plan,state:"preview"};
  requirePlan(options.yes,options.planHash,planHash);
  if(row.acknowledgedMs!==null)return {...plan,state:"already-acknowledged"};
  const lock=await acquireDestinationLock(output,{existingOnly:true});
  let state:TransferState|undefined;
  try{
    state=await TransferState.open(lock);
    await state.acknowledgeConflict(id,row.updatedMs);
    return {...plan,state:"acknowledged"};
  }finally{try{state?.close();}finally{lock.release();}}
}
