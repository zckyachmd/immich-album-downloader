import { createHash } from "node:crypto";
import type { ImmichAlbum, ImmichAsset } from "./types";

export function expectedSize(asset: ImmichAsset): number | undefined {
  const size = asset.exifInfo?.fileSizeInByte ?? asset.size ?? asset.fileSize ?? asset.originalSize;
  return Number.isSafeInteger(size) && size! > 0 ? size : undefined;
}

/** Bind a reviewed selection to the complete names and metadata used by transfer planning. */
export function membershipFingerprint(albums: readonly ImmichAlbum[]): string {
  const values = albums.map(album => ({
    id: album.id,
    name: album.albumName,
    assets: (album.assets ?? []).map(asset => ({
      id: asset.id,
      name: asset.originalFileName ?? null,
      checksum: asset.checksum ?? null,
      size: expectedSize(asset) ?? null,
    })).sort((a, b) => a.id.localeCompare(b.id)),
  })).sort((a, b) => a.id.localeCompare(b.id));
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}
