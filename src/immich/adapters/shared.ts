import { IncompleteEnumerationError } from "../../lib/errors";
import { album, count, membership, record, MAX_ASSETS, PAGE_SIZE, type NormalizedAsset } from "../contracts/normalize";
import type { ImmichTransport } from "../transport";

export async function getAlbumBoundary(transport: ImmichTransport, albumId: string, signal?: AbortSignal) {
  const result = album(await transport.album(albumId, false, signal));
  if (result.id !== albumId || result.assetCount > MAX_ASSETS) throw new IncompleteEnumerationError("Album identity or size does not match safe enumeration bounds.");
  return result;
}
export function parsePage(value: unknown, seen: Set<string>): { assets: NormalizedAsset[]; response: Record<string, unknown> } {
  const response = record(record(value, "search response").assets, "asset page");
  const assets = membership(response.items, seen, PAGE_SIZE);
  if (count(response.count, "page asset") !== assets.length) throw new IncompleteEnumerationError("Asset page count disagrees with membership.");
  return { assets, response };
}
export async function verifyComplete(transport: ImmichTransport, albumId: string, initial: Awaited<ReturnType<typeof getAlbumBoundary>>, seen: Set<string>, signal?: AbortSignal) {
  const final = await getAlbumBoundary(transport, albumId, signal);
  if (initial.assetCount !== final.assetCount || seen.size !== final.assetCount ||
      (initial.updatedAt !== undefined && initial.updatedAt !== final.updatedAt)) {
    throw new IncompleteEnumerationError("Album membership changed or differs from enumeration. Retry after the album is stable.");
  }
}
