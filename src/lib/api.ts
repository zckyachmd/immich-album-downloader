import type { AppConfig } from "./config";
import { resolveImmichClient } from "../immich/client";
import type { ImmichAlbum, ImmichAsset } from "./types";

export async function getAlbums(config: AppConfig): Promise<ImmichAlbum[]> {
  return (await resolveImmichClient(config)).listAlbums();
}

export async function getAssetsByAlbumId(config: AppConfig, albumId: string): Promise<ImmichAsset[]> {
  const assets: ImmichAsset[] = [];
  for await (const asset of (await resolveImmichClient(config)).listAlbumAssets(albumId)) assets.push(asset);
  // Only a normally completed adapter traversal can return a membership snapshot.
  return assets;
}

/** Preserve the compatibility export while using the same verified atomic transfer path. */
export { downloadAssetById } from "./transfer";
