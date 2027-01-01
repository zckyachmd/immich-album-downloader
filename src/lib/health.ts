import type { AppConfig } from "./config";
import { logError } from "./logger";
import { AppError } from "./errors";
import { resolveImmichClient } from "../immich/client";
import type { ImmichAlbum } from "./types";

/** Separate public version discovery from least-privilege authenticated album access. */
export async function checkHealthOrThrow(config: AppConfig): Promise<ImmichAlbum[]> {
  const client = await resolveImmichClient(config, true);
  const info = client.getServerInfo();
  const albums = await client.listAlbums();
  config.serverInfo = ` (${info.version}, ${info.contract.target === "legacy" ? "legacy" : "primary"} contract; not server-certified)`;
  return albums;
}

export async function checkHealth(config: AppConfig): Promise<boolean> {
  try {
    await checkHealthOrThrow(config);
    return true;
  } catch (error) {
    logError(error instanceof AppError ? error.message : "Immich connection could not be verified.");
    return false;
  }
}
