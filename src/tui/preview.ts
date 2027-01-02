import { promises as fs } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { AppConfig } from "../lib/config";
import { AppError } from "../lib/errors";
import { cancellationToken } from "../lib/cancellation";
import { getAssetsByAlbumId } from "../lib/api";
import { checkHealthOrThrow } from "../lib/health";
import { expectedSize, membershipFingerprint } from "../lib/membership";
import { withReadJournal } from "../lib/journalRead";
import { albumComponent, assetComponents, inspectExisting } from "../lib/transferPaths";
import { plannedOriginal } from "../lib/transferState";
import type { ImmichAlbum } from "../lib/types";

async function existingDirectory(directory: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || await fs.realpath(directory) !== directory) {
      throw new AppError("Destination directory is unsafe", "DESTINATION_INVALID");
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function previewSelection(config: AppConfig, ids: string[]) {
  if (!ids.length || new Set(ids).size !== ids.length) throw new AppError("Select albums", "VALIDATION_ERROR");
  const all = await checkHealthOrThrow(config);
  const byId = new Map(all.map(album => [album.id, album]));
  const albums: ImmichAlbum[] = [];
  let count = 0;
  for (const id of ids) {
    const album = byId.get(id);
    if (!album) throw new AppError("Selected album is unavailable", "RESUME_SOURCE_CHANGED");
    const assets = await getAssetsByAlbumId(config, id);
    count += assets.length;
    if (count > 250_000) throw new AppError("Album membership exceeds the supported limit", "IMMICH_INCOMPLETE");
    albums.push({ ...album, assets });
  }

  const report = {
    albums: albums.length, planned: count, newFiles: 0, verified: 0, conflicts: 0,
    knownBytes: 0, unknownSizes: 0, sizeOverflow: false, conflictPaths: [] as string[],
    fingerprint: membershipFingerprint(albums),
  };
  const requestedRoot = path.resolve(config.defaultOutput);
  let root = requestedRoot;
  let rootExists = false;
  try {
    const rootStat = await fs.lstat(requestedRoot);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()
      || (process.platform !== "win32" && ((rootStat.mode & 0o022) !== 0 || (process.getuid && rootStat.uid !== process.getuid())))) {
      throw new AppError("Destination directory is unsafe", "DESTINATION_INVALID");
    }
    root = await fs.realpath(requestedRoot);
    rootExists = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const scan = async (db?: DatabaseSync) => {
    const controller = new AbortController();
    const unsubscribe = cancellationToken.onCancel(() => controller.abort());
    if (cancellationToken.isCancelled()) controller.abort();
    try {
      const proof = db?.prepare("SELECT bytes,sha256 FROM proofs WHERE album_id=? AND asset_id=? AND relative=? AND source_identity=?");
      for (const album of albums) {
        const assets = album.assets!;
        const names = assetComponents(assets);
        const albumName = albumComponent(album.albumName, album.id);
        const directory = path.join(root, albumName);
        const directoryExists = rootExists && await existingDirectory(directory);
        for (const asset of assets) {
          cancellationToken.throwIfCancelled();
          const name = names.get(asset.id)!;
          const size = expectedSize(asset);
          if (size === undefined) report.unknownSizes++;
          else if (report.knownBytes > Number.MAX_SAFE_INTEGER - size) {
            report.knownBytes = Number.MAX_SAFE_INTEGER;
            report.sizeOverflow = true;
          } else report.knownBytes += size;
          if (!directoryExists) { report.newFiles++; continue; }
          const file = path.join(directory, name);
          let info;
          try { info = await fs.lstat(file); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") { report.newFiles++; continue; }
            throw error;
          }
          const request = plannedOriginal(album.id, asset, albumName, name, size);
          const recorded = proof?.get(request.albumId, request.assetId, request.relative, request.sourceIdentity);
          let verified = false;
          if (recorded && info.isFile() && !info.isSymbolicLink()) {
            try {
              const existing = await inspectExisting(file, controller.signal);
              verified = existing.exists && existing.bytes === recorded.bytes && existing.sha256 === recorded.sha256
                && (size === undefined || size === existing.bytes);
            } catch { cancellationToken.throwIfCancelled(); verified = false; }
          }
          if (verified) report.verified++;
          else {
            report.conflicts++;
            if (report.conflictPaths.length < 100) report.conflictPaths.push(request.relative);
          }
        }
      }
      return true;
    } finally {
      unsubscribe();
    }
  };
  const scanned = await withReadJournal(root, ({ db }) => scan(db));
  if (!scanned) await scan();
  return report;
}
