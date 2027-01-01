import { IncompleteEnumerationError } from "../../lib/errors";
import { album, membership, record, type NormalizedAsset } from "../contracts/normalize";
import type { ImmichTransport } from "../transport";

export async function* embeddedAssets(transport: ImmichTransport, albumId: string, signal?: AbortSignal): AsyncGenerator<NormalizedAsset> {
  const detail = record(await transport.album(albumId, true, signal), "embedded album");
  const info = album(detail);
  if (info.id !== albumId) throw new IncompleteEnumerationError("Album detail does not match requested album.");
  const assets = membership(detail.assets, new Set());
  if (assets.length !== info.assetCount) throw new IncompleteEnumerationError("Embedded album asset count does not match membership.");
  yield* assets;
}
