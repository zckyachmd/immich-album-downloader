import type { ImmichAlbum, ImmichAsset, ImmichAssetType } from "../../lib/types";
import { ContractError, IncompleteEnumerationError } from "../../lib/errors";

export const MAX_ASSETS = 100_000;
export const MAX_PAGES = 1_000;
export const PAGE_SIZE = 1_000;
export const MAX_ALBUMS = 100_000;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type NormalizedAsset = ImmichAsset & { originalFileName: string; type: ImmichAssetType };
export type NormalizedAlbum = ImmichAlbum & { updatedAt?: string };

export function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ContractError(`Invalid ${label} object.`);
  return value as Record<string, unknown>;
}
export function id(value: unknown, label = "identifier"): string {
  if (typeof value !== "string" || !UUID_V4.test(value)) throw new ContractError(`Invalid ${label}: expected an Immich UUIDv4.`);
  return value.toLowerCase();
}
export function count(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new ContractError(`Invalid ${label} count.`);
  return value;
}
function boundedText(value: unknown, label: string, max = 4096): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new ContractError(`Invalid ${label}.`);
  }
  return value;
}
function optionalTimestamp(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.length > 64 || !/^\d{4}-\d{2}-\d{2}T/.test(value) || !Number.isFinite(Date.parse(value))) throw new ContractError("Invalid asset or album timestamp.");
  return value;
}
export function album(value: unknown): NormalizedAlbum {
  const a = record(value, "album");
  const updatedAt = optionalTimestamp(a.updatedAt);
  // Immich AlbumResponseSchema permits an empty display name. Identity remains the UUID.
  const albumName = a.albumName === "" ? "" : boundedText(a.albumName, "album name");
  return { id: id(a.id, "album ID"), albumName, assetCount: count(a.assetCount, "album asset"), ...(updatedAt ? { updatedAt } : {}) };
}
export function asset(value: unknown): NormalizedAsset {
  const a = record(value, "asset");
  const types: readonly ImmichAssetType[] = ["IMAGE", "VIDEO", "AUDIO", "OTHER"];
  if (typeof a.type !== "string" || !types.includes(a.type as ImmichAssetType)) throw new ContractError("Invalid asset type.");
  const out: NormalizedAsset = {
    id: id(a.id, "asset ID"),
    originalFileName: boundedText(a.originalFileName, "original filename"),
    type: a.type as ImmichAssetType,
  };
  if (a.checksum !== undefined && a.checksum !== null) {
    const checksum = boundedText(a.checksum, "remote checksum", 128);
    // The public DTO does not identify path-vs-file SHA-1; treat this as opaque metadata.
    if (!/^[A-Za-z0-9+/]{27}=$/.test(checksum) || Buffer.from(checksum, "base64").length !== 20) throw new ContractError("Invalid remote checksum encoding.");
    out.checksum = checksum;
    out.checksumAlgorithm = "unknown";
  }
  if (a.exifInfo !== undefined && a.exifInfo !== null) {
    const exif = record(a.exifInfo, "EXIF");
    if (exif.fileSizeInByte !== undefined && exif.fileSizeInByte !== null) {
      out.exifInfo = { fileSizeInByte: count(exif.fileSizeInByte, "file byte") };
    }
  }
  const captured = optionalTimestamp(a.fileCreatedAt);
  if (captured) out.fileCreatedAt = captured;
  return out;
}
export function albums(value: unknown): NormalizedAlbum[] {
  if (!Array.isArray(value) || value.length > MAX_ALBUMS) throw new ContractError("Invalid or oversized album list.");
  const seen = new Set<string>();
  return value.map((item) => {
    const a = album(item);
    if (seen.has(a.id)) throw new ContractError("Duplicate album ID.");
    seen.add(a.id);
    return a;
  });
}
export function membership(values: unknown, seen: Set<string>, limit = MAX_ASSETS): NormalizedAsset[] {
  if (!Array.isArray(values) || values.length > limit) throw new IncompleteEnumerationError("Missing or oversized album membership items.");
  const result = values.map(asset);
  for (const a of result) {
    if (seen.has(a.id)) throw new IncompleteEnumerationError("Duplicate asset ID during album membership enumeration.");
    seen.add(a.id);
    if (seen.size > MAX_ASSETS) throw new IncompleteEnumerationError("Album exceeds the configured enumeration safety bound.");
  }
  return result;
}
