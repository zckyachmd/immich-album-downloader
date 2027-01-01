import { IncompleteEnumerationError } from "../../lib/errors";
import { MAX_PAGES, PAGE_SIZE, type NormalizedAsset } from "../contracts/normalize";
import type { ImmichTransport } from "../transport";
import { getAlbumBoundary, parsePage, verifyComplete } from "./shared";

export async function* cursorAssets(transport: ImmichTransport, albumId: string, signal?: AbortSignal): AsyncGenerator<NormalizedAsset> {
  const boundary = await getAlbumBoundary(transport, albumId, signal);
  const seen = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let i = 0; i < MAX_PAGES; i++) {
    const body = { filter: { albumIds: { any: [albumId] } }, size: PAGE_SIZE, withExif: true, ...(cursor === undefined ? {} : { cursor }) };
    const { assets, response } = parsePage(await transport.search(body, signal), seen);
    const next = response.nextCursor;
    if (response.nextPage !== null || (next !== null && (typeof next !== "string" || next.length === 0 || next.length > 16_384 || cursors.has(next)))) {
      throw new IncompleteEnumerationError("Invalid, repeated, or mixed-family cursor response.");
    }
    if (next !== null && assets.length === 0) throw new IncompleteEnumerationError("Cursor continuation without membership progress.");
    yield* assets;
    if (next === null) {
      await verifyComplete(transport, albumId, boundary, seen, signal);
      return;
    }
    cursor = next as string;
    cursors.add(cursor);
  }
  throw new IncompleteEnumerationError("Cursor traversal exceeded safety bounds.");
}
