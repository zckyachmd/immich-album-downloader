import inquirer from "inquirer";
import path from "node:path";
import { homedir } from "node:os";
import { writeEnvConfig } from "../cli/configFile";
import { getAssetsByAlbumId } from "../lib/api";
import { cancellationToken, setupSignalHandlers } from "../lib/cancellation";
import type { AppConfig } from "../lib/config";
import { AppError, CancellationError, IncompleteEnumerationError, ValidationError } from "../lib/errors";
import { isInteractive } from "../lib/helpers";
import { checkHealthOrThrow } from "../lib/health";
import { log, logWarn } from "../lib/logger";
import type { CliArgs, DownloadRunResult, ImmichAlbum, DownloadProgress } from "../lib/types";
import { membershipFingerprint } from "../lib/membership";
import { formatOutputFileMode, PRIVATE_OUTPUT_MODE, requireSupportedOutputMode } from "../lib/outputFileMode";
import { withTransferJob, type JobScope, type DownloadAlbumResult } from "../lib/download";
import { id as checkedAlbumId } from "../immich/contracts/normalize";

export let databaseLoaded = false;

export const loadDatabase = async () => {
  databaseLoaded = true;
  return import("../lib/db");
};

export const markDatabaseLoaded = () => {
  databaseLoaded = true;
};

const validateFlags = (options: CliArgs): void => {
  if(options["resume-job"]&&(!options.album?.length||options.all||options.only||options.exclude||options.force||options["dry-run"]||options["resume-failed"]||options["limit-size"]!==undefined||options["file-mode"]!==undefined))
    throw new ValidationError("Exact resume cannot be combined with a changed selection or policy.","resume-job");
  if ([options.all, Boolean(options.only), Boolean(options.exclude), Boolean(options.album?.length)].filter(Boolean).length > 1) {
    throw new ValidationError("Choose only one album selection mode.", "album-selection");
  }
  requireSupportedOutputMode(options["file-mode"] ?? PRIVATE_OUTPUT_MODE);
  const limitSize = options["limit-size"];
  if (limitSize !== undefined) {
    if (isNaN(limitSize)) {
      throw new ValidationError("❌ --limit-size must be a valid number.", "limit-size");
    }
    if (!(limitSize > 0 && limitSize <= 100000)) {
      throw new ValidationError("❌ --limit-size must be between 1 and 100000 MB.", "limit-size");
    }
  }

  const concurrency = options.concurrency;
  if (concurrency !== undefined) {
    if (isNaN(concurrency)) {
      throw new ValidationError("❌ --concurrency must be a valid number.", "concurrency");
    }
    if (!(concurrency >= 1 && concurrency <= 50)) {
      throw new ValidationError("❌ --concurrency must be between 1 and 50.", "concurrency");
    }
  }

  const maxRetries = options["max-retries"];
  if (maxRetries !== undefined) {
    if (isNaN(maxRetries)) {
      throw new ValidationError("❌ --max-retries must be a valid number.", "max-retries");
    }
    if (!(maxRetries >= 0 && maxRetries <= 10)) {
      throw new ValidationError("❌ --max-retries must be between 0 and 10.", "max-retries");
    }
  }

  if (options.only !== undefined && typeof options.only !== "string") {
    throw new ValidationError("❌ --only must be a string.", "only");
  }

  if (options.exclude !== undefined && typeof options.exclude !== "string") {
    throw new ValidationError("❌ --exclude must be a string.", "exclude");
  }

  if (options.output !== undefined && typeof options.output !== "string") {
    throw new ValidationError("❌ --output must be a string.", "output");
  }

  if (options["dry-run"] && options["resume-failed"]) {
    logWarn("⚠️ Dry run + resume-failed used together. Nothing will be resumed.");
  }
};

const selectTargets = async (options: CliArgs, albums: ImmichAlbum[]): Promise<ImmichAlbum[]> => {
  if (options.album?.length) {
    let ids: string[];
    try { ids = options.album.map((value) => checkedAlbumId(value, "album ID")); }
    catch { throw new ValidationError("Album selection requires exact Immich album UUIDs.", "album-selection"); }
    if (new Set(ids).size !== ids.length) throw new ValidationError("Duplicate album selection.", "album-selection");
    const byId = new Map(albums.map((album) => [album.id, album]));
    if (ids.some((id) => !byId.has(id))) throw new ValidationError("One or more requested albums were not found.", "album-selection");
    return ids.map((id) => byId.get(id)!);
  }
  if (options.all || options.only) {
    if (options.all) {
      log(`🛠  --all. ${albums.length} target(s).`);
      return albums;
    }
    const only = options.only;
    if (only) {
      const filteredAlbums = albums.filter((album) =>
        album.albumName.toLowerCase().includes(only.toLowerCase())
      );
      log(`🔎 Filtered by "--only": ${filteredAlbums.length} matched`);
      return filteredAlbums;
    }
  }

  const exclude = options.exclude;
  if (exclude) {
    const filteredAlbums = albums.filter(
      (album) => !album.albumName.toLowerCase().includes(exclude.toLowerCase())
    );
    log(`🔎 Filtered by "--exclude": ${filteredAlbums.length} matched`);
    return filteredAlbums;
  }

  if (!isInteractive(options)) {
    throw new ValidationError(
      "❌ No album selected and no TTY to prompt (non-interactive run). Use --all, --only <name>, or --exclude <name>.",
      "album-selection"
    );
  }

  const { selectedAlbums } = await inquirer.prompt([
    {
      type: "checkbox",
      name: "selectedAlbums",
      message: "🎯 Select album(s) to backup:",
      choices: albums.map((album) => ({
        name: `${album.albumName || "Untitled album"} (${album.assetCount} items)`,
        value: album,
      })),
      validate: (value) => (value.length > 0 ? true : "Please select at least one album"),
    },
  ]);

  log(`🧠 Selected ${selectedAlbums.length} album(s) via prompt.`);
  return selectedAlbums;
};

export const runDownloader = async (options: CliArgs, config: AppConfig, onProgress?: (progress: DownloadProgress) => void): Promise<DownloadRunResult> => {
  if (options["dry-run"]) options.verbose = true;

  setupSignalHandlers();

  log("📸 Immich Album Downloader\n");
  log("💡 Press Ctrl+C to cancel gracefully\n", "info");

  validateFlags(options);

  const output = options.output ?? config.defaultOutput;
  const resolvedOutputDir = path.resolve(output === "~" ? homedir() : output.startsWith("~/") ? path.join(homedir(), output.slice(2)) : output);
  log(`📂 Output directory resolved: ${resolvedOutputDir}`, "info");

  log("🔍 Checking connection to Immich server...");
  const albums = await checkHealthOrThrow(config);

  if (config.saveConfig && !options["dry-run"]) writeEnvConfig(config);

  const concurrency = options["concurrency"] ?? config.concurrency;
  const maxRetries = options["max-retries"] ?? config.maxRetries;

  log(`🔧 Configuration:`);
  if (options["limit-size"]) log(`-- Limit size: ${options["limit-size"]} MB`);
  log(`-- Concurrency: ${concurrency}${options["concurrency"] ? " (CLI)" : " (resolved configuration)"}`);
  log(`-- Max retries: ${maxRetries}${options["max-retries"] ? " (CLI)" : " (resolved configuration)"}`);
  log(`-- Output directory: ${resolvedOutputDir}${options.output ? " (CLI)" : " (resolved configuration)"}`);
  if (options.force) log("Force requests a fresh copy; protected existing originals are never overwritten. Choose a new destination.");

  if (!albums.length) { if(options["resume-job"])throw new AppError("Original resume album is no longer accessible","RESUME_SOURCE_CHANGED"); throw new ValidationError("No albums found for this account.", "album-selection"); }

  const sortedAlbums = albums.sort((a, b) => a.albumName.localeCompare(b.albumName));
  let targets:ImmichAlbum[];
  try{targets=await selectTargets(options,sortedAlbums);}
  catch(error){if(options["resume-job"])throw new AppError("Original resume album is no longer accessible","RESUME_SOURCE_CHANGED");throw error;}
  if (!targets.length) throw new ValidationError("No albums matched the selection.", "album-selection");

  // Complete every selected membership before touching any output. A partial album is not success.
  let membershipCount = 0;
  for (const album of targets) {
    cancellationToken.throwIfCancelled();
    try {
      album.assets = await getAssetsByAlbumId(config, album.id);
      membershipCount += album.assets.length;
      if (membershipCount > 250_000) throw new IncompleteEnumerationError("Selected memberships exceed the job safety bound.");
    }
    catch (err) {
      if (cancellationToken.isCancelled() || err instanceof CancellationError) throw new CancellationError();
      if (err instanceof AppError) throw err;
      throw new IncompleteEnumerationError("Selected album enumeration did not complete.");
    }
  }

  if (options.expectedMembership && membershipFingerprint(targets) !== options.expectedMembership) {
    throw new AppError("Album membership changed since preview. Review the new selection.", "STATE_PLAN_CHANGED");
  }

  const aggregate: DownloadRunResult = {
    mode: options["dry-run"] ? "dry-run" : options["resume-job"] ? "resume-job" : options["resume-failed"] ? "resume-failed" : "download",
    resumedFrom:options["resume-job"],
    fileMode:formatOutputFileMode(options["file-mode"] ?? PRIVATE_OUTPUT_MODE),
    status: "incomplete", selectedAlbums: targets.length, processedAlbums: 0, completedAlbums: 0,
    remainingAlbums: targets.length, membershipCount, planned: 0, downloaded: 0, skipped: 0,
    failed: 0, filtered: 0, localVerified: 0, localOnlyDownloaded: 0,
  };
  const failIncomplete = (message: string) => new IncompleteEnumerationError(message, { ...aggregate });
  const markProcessed = (complete: boolean) => {
    aggregate.processedAlbums++;
    aggregate.remainingAlbums--;
    if (complete) aggregate.completedAlbums++;
  };
  const execute = async (job?: JobScope): Promise<DownloadRunResult> => {
  let completedBytes = 0;
  let currentAlbumBytes = 0;
  let completedConflicts = 0;
  let currentAlbumConflicts = 0;
  const totalPlanned = job
    ? [...job.plans.values()].reduce((sum, plan) => sum + plan.entries.length + plan.missing, 0)
    : membershipCount;
  if(job){aggregate.jobId=job.jobId;aggregate.fileMode=formatOutputFileMode(job.fileMode);}
  for (const [i, album] of targets.entries()) {
    if (cancellationToken.isCancelled()) {
      logWarn(`\n⚠️  Download cancelled. Processed ${i}/${targets.length} album(s).`);
      break;
    }

    log(
      `\n💾 [${i + 1}/${targets.length}] ${
        options["dry-run"] ? "[DRY RUN] Simulating download for" : "Downloading"
      } ${album.albumName || "Untitled album"}${options["resume-failed"] ? " (Resume)" : ""}`
    );

    if (options["dry-run"]) {
      aggregate.planned += album.assets!.length;
      markProcessed(false);
      log(`🧪 Dry run: ${album.assets!.length} asset(s) found, no files downloaded.`);
      continue;
    }

    if (!album.assets?.length && !options["resume-failed"]) {
      markProcessed(true);
      logWarn("Album is empty, skip.");
      continue;
    }

    try {
      const { downloadAlbum } = await import("../lib/download.js");
      const summary: DownloadAlbumResult = await downloadAlbum(album, job?.state.lock.root ?? resolvedOutputDir, {
        force: options.force,
        resumeFailed: options["resume-failed"],
        verbose: options.verbose,
        dryRun: false,
        maxRetries: maxRetries,
        concurrencyLimit: concurrency,
        limitSize: options["limit-size"],
        config,
        job,
        onProgress: onProgress ? progress => {
          currentAlbumBytes = progress.downloadedBytes;
          currentAlbumConflicts = progress.conflicts;
          onProgress({
            ...progress,
            jobId: aggregate.jobId,
            current: aggregate.downloaded + aggregate.skipped + aggregate.failed + progress.current,
            total: totalPlanned,
            downloaded: aggregate.downloaded + progress.downloaded,
            skipped: aggregate.skipped + progress.skipped,
            failed: aggregate.failed + progress.failed,
            downloadedBytes: completedBytes + progress.downloadedBytes,
            conflicts: completedConflicts + progress.conflicts,
            // Byte totals are per album. A whole-job byte total is not available.
            totalBytes: 0,
          });
        } : undefined,
      });
      completedBytes += currentAlbumBytes;
      currentAlbumBytes = 0;
      completedConflicts += currentAlbumConflicts;
      currentAlbumConflicts = 0;
      const values = [summary?.planned, summary?.downloaded, summary?.skipped, summary?.failed, summary?.filtered, summary?.localVerified];
      if (!summary || !values.every(n => typeof n === "number" && Number.isSafeInteger(n) && n >= 0)
        || summary.planned !== summary.downloaded + summary.skipped + summary.failed
        || summary.skipped !== summary.filtered + summary.localVerified) {
        throw failIncomplete("Transfer summary is missing or inconsistent; completion cannot be proven.");
      }
      aggregate.planned += summary.planned;
      aggregate.downloaded += summary.downloaded;
      aggregate.skipped += summary.skipped;
      aggregate.failed += summary.failed;
      aggregate.filtered += summary.filtered;
      aggregate.localVerified += summary.localVerified;
      aggregate.localOnlyDownloaded += summary.downloaded;
      markProcessed(summary.failed === 0);
      if (summary.failed > 0) throw failIncomplete("Selected album transfer did not complete.");
    } catch (err) {
      if (err instanceof CancellationError || cancellationToken.isCancelled()) {
        logWarn(`\n⚠️  Download cancelled during album "${album.albumName || "Untitled album"}".`);
        break;
      }
      if (err instanceof IncompleteEnumerationError) throw err;
      throw failIncomplete("Selected album transfer stopped before a complete result was available.");
    }

    if (cancellationToken.isCancelled()) {
      logWarn(`\n⚠️  Download cancelled. Completed ${i + 1}/${targets.length} album(s).`);
      break;
    }
  }

  if (cancellationToken.isCancelled()) {
    logWarn("\n⚠️  Download process was cancelled by user.");
    logWarn("Verified completed files remain recorded. Re-run the same selection to continue; --resume-failed retries recorded unresolved failures or interruptions.");
    throw new CancellationError();
  }

  if (aggregate.remainingAlbums !== 0 || aggregate.failed !== 0) throw failIncomplete("One or more selected albums did not complete.");
  aggregate.status = options["dry-run"] ? "planned" : "complete";
  log(
    options["dry-run"]
      ? "\n🧪 Dry run completed. No files were downloaded.\n"
      : "\n✅ Selected album processing completed. Review verification levels in the transfer summary.\n"
  );
  return aggregate;
  };
  if(options["dry-run"]) return execute();
  return withTransferJob(targets,resolvedOutputDir,!!options["resume-failed"],async job=>{
    const result=await execute(job);
    return {result,complete:result.status==="complete"};
  },{resumeJobId:options["resume-job"],fileMode:options["file-mode"],limitBytes:options["limit-size"]===undefined?undefined:Math.floor(options["limit-size"]*1024*1024)});
};
