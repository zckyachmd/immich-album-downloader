import { promises as fs, constants } from "node:fs";
import { ProfileStore, normalizeBaseUrl, validateApiKey } from "../config/profiles";
import { explicitCredential } from "../config/credentials";
import { resolveRuntimeConfig } from "../config/runtime";
import { executeDownload } from "../app";
import { checkHealthOrThrow } from "../lib/health";
import { configureLogging, sanitizeForLogging } from "../lib/logger";
import { cancellationToken, setupSignalHandlers } from "../lib/cancellation";
import { AppError, IncompleteEnumerationError } from "../lib/errors";
import { exactResumeSelection, JournalIntegrityError, transferHistory, verifyTransferProofs } from "../lib/journalRead";
import type { CliArgs } from "../lib/types";
import type { WorkerMessage, WorkerRequest } from "./protocol";
import { previewSelection } from "./preview";

function send(message: WorkerMessage): void {
  if (process.connected) process.send?.(message);
}

let pendingProgress: Extract<WorkerMessage, { type: "progress" }> | undefined;
let progressTimer: ReturnType<typeof setTimeout> | undefined;
let lastProgressAt = 0;

function flushProgress(): void {
  if (progressTimer) clearTimeout(progressTimer);
  progressTimer = undefined;
  if (!pendingProgress) return;
  send(pendingProgress);
  pendingProgress = undefined;
  lastProgressAt = Date.now();
}

function reportProgress(message: Extract<WorkerMessage, { type: "progress" }>): void {
  pendingProgress = message;
  const remaining = 100 - (Date.now() - lastProgressAt);
  if (remaining <= 0 || message.current === message.total) flushProgress();
  else if (!progressTimer) progressTimer = setTimeout(flushProgress, remaining);
}

async function run(request: WorkerRequest): Promise<unknown> {
  if (request.operation === "validate") {
    const baseUrl = normalizeBaseUrl(request.baseUrl ?? "");
    if (new URL(baseUrl).protocol === "http:" && process.env.IMMICH_ALLOW_INSECURE_HTTP !== "true") {
      throw new AppError("HTTPS is required", "CONFIG_ERROR");
    }
    if (process.env.IMMICH_SSL_VERIFY === "false") throw new AppError("Disabling TLS verification is not supported", "CONFIG_ERROR");
    if (await explicitCredential({}) !== undefined) throw new AppError("Choose either the session API key or an explicit credential source.", "CONFIG_ERROR");
    const apiKey = validateApiKey(request.key ?? "");
    configureLogging({ machine: true, secrets: [apiKey] });
    const config = { apiKey, baseUrl, defaultOutput: request.output ?? "./downloads", sslVerify: true,
      concurrency: 5, maxRetries: 3, downloadTimeout: 180000, serverInfo: "" };
    const albums = await checkHealthOrThrow(config);
    return { albums, serverInfo: config.serverInfo };
  }
  const store = new ProfileStore();
  const profile = store.selected(request.profile);
  if (!profile || (request.profileId && profile.id !== request.profileId)
      || (request.baseUrl && profile.baseUrl !== request.baseUrl)
      || (request.profileOutput && profile.output !== request.profileOutput)) {
    throw new AppError("Profile changed. Reload it and review the selection.", "STATE_PLAN_CHANGED");
  }
  const config = await resolveRuntimeConfig({
    profile: request.profile,
    output: request.output,
    concurrency: request.concurrency,
    maxRetries: request.maxRetries,
  }, store, request.key);
  if (request.timeout !== undefined) {
    if (!Number.isSafeInteger(request.timeout) || request.timeout < 5000 || request.timeout > 600000) {
      throw new AppError("Invalid download timeout", "CONFIG_ERROR");
    }
    config.downloadTimeout = request.timeout;
  }
  configureLogging({ machine: true, secrets: [config.apiKey] });
  switch (request.operation) {
    case "albums":
      return checkHealthOrThrow(config);
    case "doctor": {
      let destination = "available";
      try {
        const info = await fs.lstat(config.defaultOutput);
        if (!info.isDirectory() || info.isSymbolicLink()) destination = "invalid";
        else await fs.access(config.defaultOutput, constants.R_OK | constants.W_OK);
      } catch (error) {
        destination = (error as NodeJS.ErrnoException).code === "ENOENT" ? "not-created" : "unavailable";
      }
      const albums = await checkHealthOrThrow(config);
      return { destination, output: config.defaultOutput, serverInfo: config.serverInfo, albumCount: albums.length };
    }
    case "history":
      return transferHistory(config.defaultOutput, request.jobId, { limit: 20, offset: request.offset ?? 0 });
    case "verify":
      return verifyTransferProofs(config.defaultOutput, undefined, (current, total) => reportProgress({
        type: "progress", current, total, downloaded: current, skipped: 0, failed: 0,
        downloadedBytes: 0, totalBytes: 0, conflicts: 0, active: [],
      }));
    case "preview":
      return previewSelection(config, request.albums ?? []);
    case "download":
    case "resume": {
      let albums = request.albums;
      if (request.operation === "resume") {
        if (!request.jobId) throw new AppError("Job ID required", "CONFIG_ERROR");
        const selection = await exactResumeSelection(config.defaultOutput, request.jobId);
        if (!selection.planned) return { status: "complete", planned: 0 };
        albums = selection.albumIds;
      }
      if (!albums?.length) throw new AppError("Select at least one album", "CONFIG_ERROR");
      const args: CliArgs = {
        _: [], $0: "immich-album-downloader", all: false, album: albums,
        "dry-run": false, output: config.defaultOutput, expectedMembership: request.fingerprint,
        interactive: false, "reset-config": false, "save-config": false, force: false,
        "resume-failed": false, "resume-job": request.operation === "resume" ? request.jobId : undefined,
        verbose: false, "cleanup-db-all": false, "list-backups": false, help: false,
      };
      return executeDownload(args, config, progress => reportProgress({ type: "progress", ...progress }));
    }
  }
}

process.once("disconnect", () => cancellationToken.cancel("Parent session ended"));

process.once("message", async (request: WorkerRequest) => {
  setupSignalHandlers();
  try {
    const data = await run(request);
    flushProgress();
    send({ type: "result", data });
  } catch (error) {
    flushProgress();
    const code = error instanceof AppError ? error.code : "UNEXPECTED_ERROR";
    const data = error instanceof JournalIntegrityError ? error.report
      : error instanceof IncompleteEnumerationError ? error.outcome : undefined;
    send({ type: "error", code, message: sanitizeForLogging(error instanceof AppError ? error.message : "Operation failed"), data });
  } finally {
    if (progressTimer) clearTimeout(progressTimer);
    process.disconnect?.();
  }
});
