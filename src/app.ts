import { ensureStateScope, resolveRuntimeConfig } from "./config/runtime";
import { databaseLoaded, loadDatabase, runDownloader } from "./core/downloader";
import { resolveOutputPath } from "./config/paths";
import type { AppConfig } from "./lib/config";
import type { CliArgs, DownloadRunResult, DownloadProgress } from "./lib/types";
import { CancellationError, ConfigurationError, toErrorMessage, ValidationError } from "./lib/errors";
import { configureLogging, logError } from "./lib/logger";

export const run = async (argv?: CliArgs, resolved?: AppConfig): Promise<number> => {
  if (!argv) throw new ConfigurationError("Explicit programmatic arguments are required.");
  if (
    argv["cleanup-db"] !== undefined ||
    argv["backup-db"] !== undefined ||
    argv["restore-db"] !== undefined ||
    argv["list-backups"]
  ) {
    logError("Unscoped legacy state maintenance is deferred until the verified migration phase.");
    return 2;
  }

  await executeDownload(argv, resolved);
  return 0;
};

export async function executeDownload(argv: CliArgs, resolved?: AppConfig, onProgress?: (progress: DownloadProgress) => void): Promise<DownloadRunResult> {
  if (!resolved && (argv["api-key"] || argv["save-config"] || argv["reset-config"])) {
    throw new ConfigurationError("Legacy plaintext credential/config options are not supported.");
  }
  const config = resolved ?? await resolveRuntimeConfig({
    baseUrl: argv["base-url"], output: argv.output, concurrency: argv.concurrency, maxRetries: argv["max-retries"],
  });
  if (resolved?.saveConfig) throw new ConfigurationError("Plaintext credential persistence is not supported.");
  const effective = { ...config, defaultOutput: resolveOutputPath(argv.output ?? config.defaultOutput), saveConfig: false };
  ensureStateScope(effective);
  configureLogging({ secrets: [effective.apiKey] });
  return runDownloader({ ...argv, output: effective.defaultOutput }, effective, onProgress);
}

export const handleFatalError = async (err: unknown): Promise<number> => {
  let exitCode = 1;

  if (err instanceof CancellationError) {
    exitCode = 130;
  } else if (err instanceof ConfigurationError) {
    logError(`💥 Configuration Error: ${err.message}`);
  } else if (err instanceof ValidationError) {
    logError(`💥 Validation Error: ${err.message}`);
  } else if (err instanceof Error) {
    logError(`💥 Error: ${err.message}`);

  } else {
    logError(`💥 Error: ${String(err)}`);
  }

  if (databaseLoaded) {
    try {
      const { closeDatabase } = await loadDatabase();
      closeDatabase();
    } catch (dbErr) {
      logError(`⚠️  Failed to close database: ${toErrorMessage(dbErr)}`);
    }
  }

  return exitCode;
};

export const closeDatabaseOnExit = () => {
  process.once("beforeExit", async () => {
    if (!databaseLoaded) return;

    try {
      const { closeDatabase } = await loadDatabase();
      closeDatabase();
    } catch {
      // Best-effort cleanup on exit
    }
  });
};
