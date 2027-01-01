import path from "node:path";
import { log, logError, logProgress, resetProgressTracking } from "./logger";
import { formatFileSize } from "./helpers";
import type { AppConfig } from "./config";
import { cancellationToken } from "./cancellation";
import { AppError, CancellationError } from "./errors";
import type { ImmichAlbum, ImmichAsset } from "./types";
import { transferAsset } from "./transfer";
import { TransferError } from "./atomicTransfer";
import { albumComponent, assetComponents, inspectExisting, localProof, prepareAlbumDirectory } from "./transferPaths";

export interface DownloadOptions {
  force?: boolean;
  resumeFailed?: boolean;
  verbose?: boolean;
  dryRun?: boolean;
  maxRetries?: number;
  concurrencyLimit?: number;
  limitSize?: number;
  config: AppConfig;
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

function expectedSize(asset: ImmichAsset): number | undefined {
  const n = asset.exifInfo?.fileSizeInByte ?? asset.size ?? asset.fileSize ?? asset.originalSize;
  return Number.isSafeInteger(n) && n! > 0 ? n : undefined;
}

function errorLabel(error: unknown): string {
  // Do not persist arbitrary exceptions, URLs, raw response bodies or credentials.
  return error instanceof AppError ? error.code : "UNEXPECTED_TRANSFER_ERROR";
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
  const names = assetComponents(album.assets);
  const albumName = albumComponent(album.albumName, album.id);
  if (options.dryRun) {
    result.planned = album.assets.length;
    log(`Dry run: ${result.planned} original(s) planned; no files or state written.`);
    return result;
  }
  const db = await import("./db");
  let assets = album.assets;
  if (options.resumeFailed) {
    const failedIds = new Set(await db.getFailedAssets(album.id));
    const visibleIds = new Set(assets.map(a => a.id));
    for (const id of failedIds) {
      if (!visibleIds.has(id)) result.failed++;
    }
    assets = assets.filter(a => failedIds.has(a.id));
  }
  result.planned = assets.length + result.failed;
  if (!result.planned) return result;

  const dir = await prepareAlbumDirectory(outputDir, albumName);
  const totalBytes = assets.reduce((sum, asset) => sum + (expectedSize(asset) ?? 0), 0);
  let completedBytes = 0;
  resetProgressTracking();
  const progress = () => logProgress(result.downloaded + result.skipped + result.failed, result.planned, {
    downloaded: result.downloaded,
    skipped: result.skipped,
    failed: result.failed,
    downloadedBytes: completedBytes,
    totalBytes,
  });
  log(`Processing ${result.planned} original(s)${totalBytes > 0 ? ` (${formatFileSize(totalBytes)})` : ""}.`);
  progress();

  const controller = new AbortController();
  const unsubscribe = cancellationToken.onCancel(() => controller.abort());
  if (cancellationToken.isCancelled()) controller.abort();
  let index = 0;
  const worker = async () => {
    while (!controller.signal.aborted) {
      const asset = assets[index++];
      if (!asset) return;
      const name = names.get(asset.id)!;
      const file = path.join(dir, name);
      const size = expectedSize(asset);
      let preserveProof = false;
      try {
        cancellationToken.throwIfCancelled();
        if (limit !== undefined && size !== undefined && size > limit) {
          result.skipped++; result.filtered++;
          continue;
        }

        const existing = await inspectExisting(file, controller.signal);
        if (existing.exists) {
          const proof = localProof(asset, name, existing.bytes, existing.sha256);
          const recorded = (size === undefined || size === existing.bytes) &&
            await db.assetAlreadyDownloaded(asset.id, album.id, proof, dir);
          if (recorded && !options.force) {
            result.skipped++; result.localVerified++;
            completedBytes += existing.bytes;
            continue;
          }
          preserveProof = recorded;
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
        });
        // A remote checksum token is opaque. Local proof uses our computed SHA-256, not that token as a digest.
        const proof = localProof(asset, name, receipt.bytes, receipt.sha256);
        await db.markAssetAsDownloaded(asset.id, album.id, proof, dir);
        completedBytes += receipt.bytes;
        result.downloaded++;
      } catch (error) {
        if (error instanceof CancellationError || cancellationToken.isCancelled() || controller.signal.aborted) {
          controller.abort();
          return;
        }
        if (error instanceof TransferError && error.code === "SIZE_LIMIT") {
          result.skipped++; result.filtered++;
          continue;
        }
        result.failed++;
        const reason = errorLabel(error);
        // If persistence fails after publish, a valid file remains on disk but the job is incomplete.
        if (!preserveProof) {
          try { await db.markAssetAsFailed(asset.id, album.id, reason); }
          catch { logError("Unable to persist failed transfer state."); }
        }
        if (options.verbose || result.failed <= 10) logError(`Failed: ${name} (${reason})`);
      } finally {
        progress();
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
