import { IncompleteEnumerationError } from "../../lib/errors";
import { MAX_PAGES, PAGE_SIZE, type NormalizedAsset } from "../contracts/normalize";
import type { ImmichTransport } from "../transport";
import { getAlbumBoundary, parsePage, verifyComplete } from "./shared";

export async function* pageAssets(transport: ImmichTransport, albumId: string, signal?: AbortSignal): AsyncGenerator<NormalizedAsset> {
  const boundary = await getAlbumBoundary(transport, albumId, signal);
  const seen = new Set<string>();
  let page = 1;
  for (let i = 0; i < MAX_PAGES; i++) {
    const body = { albumIds: [albumId], page, size: PAGE_SIZE, withExif: true };
    const { assets, response } = parsePage(await transport.search(body, signal), seen);
    // v3.0.0 explicitly emits nextPage as string or null; total is per-page, never completion proof.
    if (response.nextPage !== null && (typeof response.nextPage !== "string" || response.nextPage !== String(page + 1))) {
      throw new IncompleteEnumerationError("Invalid or non-progressing page continuation.");
    }
    if (response.nextPage !== null && assets.length === 0) throw new IncompleteEnumerationError("Page continuation without membership progress.");
    if ("nextCursor" in response && response.nextCursor !== null) throw new IncompleteEnumerationError("Unexpected cursor in page contract.");
    yield* assets;
    if (response.nextPage === null) {
      await verifyComplete(transport, albumId, boundary, seen, signal);
      return;
    }
    page++;
  }
  throw new IncompleteEnumerationError("Page traversal exceeded safety bounds.");
}
