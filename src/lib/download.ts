import path from "node:path";
import { log, logError, logProgress, resetProgressTracking } from "./logger";
import { formatFileSize } from "./helpers";
import type { AppConfig } from "./config";
import { cancellationToken } from "./cancellation";
import { AppError, CancellationError } from "./errors";
import type { ImmichAlbum, ImmichAsset, DownloadProgress } from "./types";
import { transferAsset } from "./transfer";
import { expectedSize } from "./membership";
import { PRIVATE_OUTPUT_MODE, requireSupportedOutputMode, type OutputFileMode } from "./outputFileMode";
import { TransferError } from "./atomicTransfer";
import { albumComponent, assetComponents, inspectExisting, prepareAlbumDirectory } from "./transferPaths";

import { acquireDestinationLock } from "./destinationLock";
import { runtimeStateDirectory } from "../config/runtime";
import { TransferState, plannedOriginal, type PlannedOriginal } from "./transferState";

interface AlbumPlan { entries: { asset: ImmichAsset; request: PlannedOriginal; name: string }[]; missing: number; albumName: string }
export interface JobScope { state: TransferState; jobId: string; plans: ReadonlyMap<string, AlbumPlan>; limitBytes?:number; fileMode:OutputFileMode }
export interface DownloadOptions {
  force?: boolean;
  resumeFailed?: boolean;
  verbose?: boolean;
  dryRun?: boolean;
  maxRetries?: number;
  concurrencyLimit?: number;
  limitSize?: number;
  fileMode?: OutputFileMode;
  config: AppConfig;
  job?: JobScope;
  onProgress?: (progress: DownloadProgress) => void;
}

export interface DownloadAlbumResult {
  downloaded: number;
  skipped: number;
  failed: number;
  /** Intentionally excluded by size, not an integrity-verified local file. */
  filtered: number;
  /** Previously recorded originals whose local bytes still match the local proof. */
  localVerified: number;
  planned: number;
}

function errorLabel(error: unknown): string {
  // Do not persist arbitrary exceptions, URLs, raw response bodies or credentials.
  return error instanceof AppError ? error.code : "UNEXPECTED_TRANSFER_ERROR";
}

function makeAlbumPlan(album: ImmichAlbum, state: TransferState, resume: boolean, exact?:PlannedOriginal[]): AlbumPlan {
  if (!Array.isArray(album.assets)) throw new TransferError("Album membership must be enumerated before downloading", "INCOMPLETE_MEMBERSHIP");
  const names = assetComponents(album.assets), albumName = albumComponent(album.albumName,album.id);
  const failed = exact ? new Set(exact.map(item=>item.assetId)) : resume ? state.failed(album.id) : undefined;
  const visible = new Set(album.assets.map(asset=>asset.id));
  const entries = album.assets.filter(asset=>!failed || failed.has(asset.id)).map(asset=>{
    const name=names.get(asset.id)!;
    return {asset,name,request:plannedOriginal(album.id,asset,albumName,name,expectedSize(asset))};
  });
  const missing = failed ? [...failed].filter(id=>!visible.has(id)).length : 0;
  if(exact){
    const original=new Map(exact.map(item=>[item.assetId,item]));
    if(missing||entries.some(({request})=>{
      const before=original.get(request.assetId);
      return !before||before.relative!==request.relative||before.sourceIdentity!==request.sourceIdentity||
        (before.expectedSize!==undefined&&before.expectedSize!==request.expectedSize);
    }))throw new TransferError("Original resume membership or metadata changed; no new transfer started","RESUME_SOURCE_CHANGED");
  }
  return {entries,missing,albumName};
}

/** Complete enumeration occurs before this boundary. One lock covers all selected albums. */
export async function withTransferJob<T>(albums: ImmichAlbum[], outputDir: string, resume: boolean, execute: (job: JobScope)=>Promise<{ result: T; complete: boolean }>, policy:{limitBytes?:number;resumeJobId?:string;fileMode?:OutputFileMode}={}): Promise<T> {
  const controller=new AbortController();
  const unsubscribe=cancellationToken.onCancel(()=>controller.abort());
  if(cancellationToken.isCancelled()) controller.abort();
  let lock: Awaited<ReturnType<typeof acquireDestinationLock>> | undefined;
  let state: TransferState | undefined;
  let jobId: string | undefined;
  try {
    runtimeStateDirectory(); // Reject old scopes before creating destination coordination.
    lock=await acquireDestinationLock(outputDir,{signal:controller.signal});
    state=await TransferState.open(lock);
    await state.recover();
    cancellationToken.throwIfCancelled();
    if(new Set(albums.map(album=>album.id)).size!==albums.length) throw new TransferError("Duplicate album selection","DUPLICATE_MEMBERSHIP");
    const exact=policy.resumeJobId?state.resumePlan(policy.resumeJobId):undefined;
    const byAlbum=new Map<string,PlannedOriginal[]>();
    for(const item of exact?.items??[]){const items=byAlbum.get(item.albumId)??[];items.push(item);byAlbum.set(item.albumId,items);}
    if(exact&&[...byAlbum.keys()].some(id=>!albums.some(album=>album.id===id)))throw new TransferError("Original resume album is no longer in the selected membership","RESUME_SOURCE_CHANGED");
    const limitBytes=exact?exact.limitBytes:policy.limitBytes;
    const fileMode=exact?.fileMode??policy.fileMode??PRIVATE_OUTPUT_MODE;
    requireSupportedOutputMode(fileMode);
    const plans=new Map(albums.map(album=>[album.id,makeAlbumPlan(album,state!,resume,exact?(byAlbum.get(album.id)??[]):undefined)]));
    jobId=await state.start([...plans.values()].flatMap(plan=>plan.entries.map(e=>e.request)),{selectedAlbums:albums.length,missing:[...plans.values()].reduce((n,p)=>n+p.missing,0),resume,limitBytes,fileMode,resumeJobId:policy.resumeJobId});
    const outcome=await execute({state,jobId,plans,limitBytes,fileMode});
    await state.finish(jobId,outcome.complete?"complete":"incomplete");
    return outcome.result;
  } catch (error) {
    if(state&&jobId) await state.finish(jobId,cancellationToken.isCancelled()||error instanceof CancellationError?"cancelled":"incomplete");
    throw error;
  } finally { unsubscribe(); try { state?.close(); } finally { lock?.release(); } }
}

export async function downloadAlbum(
  album: ImmichAlbum,
  outputDir: string,
  options: DownloadOptions
): Promise<DownloadAlbumResult> {
  cancellationToken.throwIfCancelled();
  if (!Array.isArray(album.assets)) {
    throw new TransferError("Album membership must be enumerated before downloading", "INCOMPLETE_MEMBERSHIP");
  }
  const result: DownloadAlbumResult = { downloaded: 0, skipped: 0, failed: 0, filtered: 0, localVerified: 0, planned: 0 };
  const maxRetries = options.maxRetries ?? options.config.maxRetries;
  const concurrency = options.concurrencyLimit ?? options.config.concurrency;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 50) throw new TransferError("Invalid concurrency", "TRANSFER_OPTIONS");
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0 || maxRetries > 10) throw new TransferError("Invalid retry budget", "TRANSFER_OPTIONS");
  let limit: number | undefined;
  if (options.limitSize !== undefined) {
    limit = Math.floor(options.limitSize * 1024 * 1024);
    if (!Number.isSafeInteger(limit) || limit < 1) throw new TransferError("Invalid size limit", "TRANSFER_OPTIONS");
  }

  // Plan across the complete membership, not just the failed subset, so retries use the same paths.
  assetComponents(album.assets);
  if (options.dryRun) {
    result.planned = album.assets.length;
    log(`Dry run: ${result.planned} original(s) planned; no files or state written.`);
    return result;
  }
  if (!options.job) return withTransferJob([album],outputDir,!!options.resumeFailed,async job=>{
    const result=await downloadAlbum(album,job.state.lock.root,{...options,job});
    return {result,complete:result.failed===0};
  },{limitBytes:limit,fileMode:options.fileMode});
  const {state,jobId,plans}=options.job;
  limit=options.job.limitBytes;
  const plan=plans.get(album.id);
  if (!plan) throw new TransferError("Album missing from durable plan","TRANSFER_STATE");
  const assets=plan.entries;
  result.failed=plan.missing;
  result.planned=assets.length+result.failed;
  if (!result.planned) return result;
  const dir=await prepareAlbumDirectory(state.lock.root,plan.albumName);
  const totalBytes=assets.reduce((sum,entry)=>sum+(expectedSize(entry.asset)??0),0);
  let completedBytes = 0;
  let transferredBytes = 0;
  let conflicts = 0;
  let lastReport = 0;
  const active = new Map<string, { name: string; bytes: number; totalBytes?: number; attempt: number }>();
  resetProgressTracking();
  const progress = (force = false) => {
    const current = result.downloaded + result.skipped + result.failed;
    logProgress(current, result.planned, {
      downloaded: result.downloaded, skipped: result.skipped, failed: result.failed,
      downloadedBytes: completedBytes, totalBytes,
    });
    if (!options.onProgress) return;
    const now = Date.now();
    if (!force && now - lastReport < 100) return;
    lastReport = now;
    const value: DownloadProgress = {
      current, total: result.planned, downloaded: result.downloaded, skipped: result.skipped, failed: result.failed,
      downloadedBytes: transferredBytes + [...active.values()].reduce((sum, item) => sum + item.bytes, 0),
      totalBytes, conflicts, active: [...active.values()],
    };
    try { options.onProgress(value); } catch { /* Reporting must not affect a transfer. */ }
  };
  log(`Processing ${result.planned} original(s)${totalBytes > 0 ? ` (${formatFileSize(totalBytes)})` : ""}.`);
  progress();

  const controller = new AbortController();
  const unsubscribe = cancellationToken.onCancel(() => controller.abort());
  if (cancellationToken.isCancelled()) controller.abort();
  let index = 0;
  const worker = async () => {
    while (!controller.signal.aborted) {
      const entry = assets[index++];
      if (!entry) return;
      const {asset,name,request}=entry;
      const file = path.join(dir, name);
      const size = expectedSize(asset);

      try {
        cancellationToken.throwIfCancelled();
        if (limit !== undefined && size !== undefined && size > limit) {
          await state.setItem(jobId,request,"filtered");
          result.skipped++; result.filtered++;
          continue;
        }

        const existing = await inspectExisting(file, controller.signal);
        if (existing.exists) {
          const recorded = (size === undefined || size === existing.bytes) && state.matches(request,existing);
          if (recorded && !options.force) {
            await state.setItem(jobId,request,"local_verified");
            result.skipped++; result.localVerified++;
            completedBytes += existing.bytes;
            continue;
          }

          // Force is never permission to overwrite an unrelated or previously downloaded original.
          throw new TransferError(
            recorded ? "Force cannot overwrite an existing original; select a new destination" : "Existing destination is not a verified prior local download",
            "DESTINATION_EXISTS"
          );
        }

        if (options.verbose) log(`Downloading: ${name}`);
        const receipt = await transferAsset(options.config, asset.id, file, maxRetries, {
          destinationRoot: dir,
          expectedSize: size,
          maxBytes: limit,
          signal: controller.signal,
          journal: state.hooks(jobId,request),
          onBytes: options.onProgress ? (bytes, attempt) => {
            active.set(asset.id, { name, bytes, totalBytes: size, attempt });
            progress(bytes === 0);
          } : undefined,
          fileMode: options.job!.fileMode,
        });

        completedBytes += receipt.bytes;
        transferredBytes += receipt.bytes;
        result.downloaded++;
      } catch (error) {
        if (error instanceof CancellationError || cancellationToken.isCancelled() || controller.signal.aborted) {
          controller.abort();
          return;
        }
        if (error instanceof TransferError && error.code === "SIZE_LIMIT") {
          await state.setItem(jobId,request,"filtered");
          result.skipped++; result.filtered++;
          continue;
        }
        result.failed++;
        const reason = errorLabel(error);
        if (reason === "DESTINATION_EXISTS") conflicts++;
        // If persistence fails after publish, a valid file remains on disk but the job is incomplete.
        await state.setItem(jobId,request,"failed",reason);
        if (options.verbose || result.failed <= 10) logError(`Failed: ${name} (${reason})`);
      } finally {
        active.delete(asset.id);
        progress(true);
      }
    }
  };

  try {
    // Drain all workers before returning or surfacing cancellation; no background writes after exit.
    await Promise.allSettled(Array.from({ length: Math.min(concurrency, assets.length) }, worker)).then(results => {
      const rejected = results.find(r => r.status === "rejected");
      if (rejected?.status === "rejected") throw rejected.reason;
    });
    cancellationToken.throwIfCancelled();
    if (controller.signal.aborted) throw new CancellationError();
  } finally {
    unsubscribe();
  }
  log(`Downloaded ${result.downloaded}, skipped ${result.skipped} (${result.localVerified} local proof, ${result.filtered} size-filtered), failed ${result.failed}.`);
  return result;
}
