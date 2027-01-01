import type { AppConfig } from "../lib/config";
import { APIError, AppError, CompatibilityError, IncompleteEnumerationError } from "../lib/errors";
import type { NormalizedAlbum, NormalizedAsset } from "./contracts/normalize";
import { albums, id } from "./contracts/normalize";
import { resolveVersion, type ServerInfo } from "./contracts/manifest";
import { ImmichTransport, normalizeApiBase, type OriginalStream } from "./transport";
import { embeddedAssets } from "./adapters/embedded";
import { pageAssets } from "./adapters/page";
import { cursorAssets } from "./adapters/cursor";

export interface ImmichReadPort {
  getServerInfo(): ServerInfo;
  listAlbums(signal?: AbortSignal): Promise<NormalizedAlbum[]>;
  /** Consume to normal completion before committing membership. Partial yields are not completion. */
  listAlbumAssets(albumId: string, signal?: AbortSignal): AsyncIterable<NormalizedAsset>;
  openOriginal(assetId: string, signal?: AbortSignal): Promise<OriginalStream>;
}

export class ImmichReadClient implements ImmichReadPort {
  private constructor(private readonly transport: ImmichTransport, private readonly info: ServerInfo) {}
  static async connect(config: AppConfig, signal?: AbortSignal): Promise<ImmichReadClient> {
    const transport = new ImmichTransport(config);
    try {
      const info = resolveVersion(await transport.version(signal));
      return new ImmichReadClient(transport, info);
    } catch (error) {
      if (error instanceof APIError && error.statusCode === 404) throw new CompatibilityError("Immich public version endpoint unavailable. Earlier v1 or an unrecognized API base is unsupported; no alternate endpoints were probed.");
      throw error;
    }
  }
  getServerInfo(): ServerInfo { return this.info; }
  async listAlbums(signal?: AbortSignal): Promise<NormalizedAlbum[]> {
    return albums(await this.transport.albums(signal));
  }
  async *listAlbumAssets(albumId: string, signal?: AbortSignal): AsyncIterable<NormalizedAsset> {
    const normalized = id(albumId, "album ID");
    try {
      switch (this.info.contract.family) {
        case "embedded": yield* embeddedAssets(this.transport, normalized, signal); break;
        case "flat-page": yield* pageAssets(this.transport, normalized, signal); break;
        case "nested-cursor": yield* cursorAssets(this.transport, normalized, signal); break;
      }
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new IncompleteEnumerationError("Album membership did not complete.");
    }
  }
  openOriginal(assetId: string, signal?: AbortSignal): Promise<OriginalStream> {
    return this.transport.original(id(assetId, "asset ID"), signal);
  }
}

interface CachedClient {
  base: string; apiKey: string; sslVerify: boolean; downloadTimeout: number; maxRetries: number;
  client: Promise<ImmichReadClient>;
}
const clients = new WeakMap<AppConfig, CachedClient>();
/** Cache only in-memory for a run/config identity; changed endpoint/credentials force a new public handshake. */
export async function resolveImmichClient(config: AppConfig, refresh = false): Promise<ImmichReadClient> {
  const base = normalizeApiBase(config.baseUrl);
  const previous = clients.get(config);
  if (!refresh && previous && previous.base === base && previous.apiKey === config.apiKey && previous.sslVerify === config.sslVerify &&
      previous.downloadTimeout === config.downloadTimeout && previous.maxRetries === config.maxRetries) return previous.client;
  const entry = { base, apiKey: config.apiKey, sslVerify: config.sslVerify, downloadTimeout: config.downloadTimeout, maxRetries: config.maxRetries, client: ImmichReadClient.connect(config) };
  clients.set(config, entry);
  try { return await entry.client; }
  catch (error) { if (clients.get(config) === entry) clients.delete(config); throw error; }
}
