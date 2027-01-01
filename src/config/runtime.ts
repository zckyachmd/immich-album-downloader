import path from "node:path";
import { createHash } from "node:crypto";
import { ConfigurationError } from "../lib/errors";
import type { AppConfig } from "../lib/config";
import { DEFAULT_ORIGINAL_TIMEOUT_MS } from "../lib/timeouts";
import { ProfileStore, normalizeBaseUrl } from "./profiles";
import { resolveCredential, type CredentialOptions } from "./credentials";
import { resolveAppPaths, resolveOutputPath } from "./paths";

export interface RuntimeOptions extends CredentialOptions {
  profile?: string;
  baseUrl?: string;
  output?: string;
  concurrency?: number;
  maxRetries?: number;
  ephemeral?: boolean;
}

let stateDir: string | undefined;
let stateIdentity: string | undefined;

// Current legacy ledger has no server/account identity. Keep new state isolated by
// profile, server, private credential fingerprint and destination until verified migration.
function scopeIdentity(config: AppConfig): string {
  return createHash("sha256").update(JSON.stringify([
    normalizeBaseUrl(config.baseUrl), createHash("sha256").update(config.apiKey).digest("hex"), resolveOutputPath(config.defaultOutput),
  ])).digest("hex");
}

export function configureStateScope(config: AppConfig, profileId: string): void {
  const identity = scopeIdentity(config);
  const digest = createHash("sha256").update(JSON.stringify([profileId, identity])).digest("hex");
  const directory = path.join(resolveAppPaths().state, "downloads", digest);
  if (stateDir && stateDir !== directory) throw new ConfigurationError("A different download scope is already open in this process. Start a new invocation.");
  stateDir = directory;
  stateIdentity = identity;
}

export function ensureStateScope(config: AppConfig): void {
  if (!stateDir) configureStateScope(config, "programmatic");
  else if (stateIdentity !== scopeIdentity(config)) throw new ConfigurationError("Download configuration differs from the established state scope.");
}
export function runtimeStateDirectory(): string {
  if (!stateDir) throw new ConfigurationError("No download state scope has been established.");
  return stateDir;
}

function integer(value: string | number | undefined, fallback: number, min: number, max: number): number {
  const number = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw new ConfigurationError("Invalid numeric download preference.");
  }
  return number;
}

export async function resolveRuntimeConfig(options: RuntimeOptions, store = new ProfileStore()): Promise<AppConfig> {
  const selected = options.ephemeral ? undefined : store.selected(options.profile);
  if (options.ephemeral && options.profile) throw new ConfigurationError("Choose a profile or ephemeral mode, not both.");
  const override = options.baseUrl ?? process.env.IMMICH_BASE_URL;
  if (selected && override && normalizeBaseUrl(override) !== selected.baseUrl) {
    throw new ConfigurationError("Server URL does not match the selected profile. Use --ephemeral and an explicit key.");
  }
  const baseUrl = selected?.baseUrl ?? (override ? normalizeBaseUrl(override) : undefined);
  if (!baseUrl) throw new ConfigurationError("Select/create a profile or provide --base-url.");
  if (new URL(baseUrl).protocol === "http:" && process.env.IMMICH_ALLOW_INSECURE_HTTP !== "true") {
    throw new ConfigurationError("HTTPS is required unless IMMICH_ALLOW_INSECURE_HTTP=true is explicitly set.");
  }
  if (process.env.IMMICH_SSL_VERIFY === "false") {
    throw new ConfigurationError("Disabling TLS verification is not supported by the Node CLI.");
  }
  const config: AppConfig = {
    apiKey: await resolveCredential(store, selected, options),
    baseUrl,
    defaultOutput: resolveOutputPath(options.output ?? process.env.DEFAULT_OUTPUT ?? selected?.output ?? "./downloads"),
    sslVerify: true,
    concurrency: integer(options.concurrency ?? process.env.IMMICH_CONCURRENCY, 5, 1, 50),
    maxRetries: integer(options.maxRetries ?? process.env.IMMICH_MAX_RETRIES, 3, 0, 10),
    downloadTimeout: integer(process.env.IMMICH_DOWNLOAD_TIMEOUT, DEFAULT_ORIGINAL_TIMEOUT_MS, 5000, 600000),
    saveConfig: false,
  };
  configureStateScope(config, selected?.id ?? "ephemeral");
  return config;
}
