import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { finalizePublishedOutputMode, OutputFileModeError, PRIVATE_OUTPUT_MODE, requireSupportedOutputMode, type OutputFileMode } from "./outputFileMode";
import { APIError, AppError, CancellationError, NetworkError } from "./errors";

export interface OriginalStream {
  body: ReadableStream<Uint8Array>;
  contentLength?: number;
  close(): Promise<void>;
}
export type OpenOriginal = (signal: AbortSignal) => Promise<OriginalStream>;

export interface TrustedDigest {
  algorithm: "sha256" | "sha1";
  hex: string;
}
export interface TransferIdentity { dev: number; ino: number }
export interface TransferIntentPaths { tempPath: string; finalPath: string; parent: TransferIdentity }
export interface TransferJournalHooks {
  begin(paths: TransferIntentPaths): Promise<void>;
  opened(identity: TransferIdentity): Promise<void>;
  prepared(receipt: TransferReceipt): Promise<void>;
  committed(): Promise<void>;
  abandoned(): Promise<void>;
  cleaned(): Promise<void>;
}
export interface TransferOptions {
  timeoutMs: number;
  idleTimeoutMs?: number;
  maxRetries?: number;
  maxBytes?: number;
  expectedSize?: number;
  trustedDigest?: TrustedDigest;
  destinationRoot?: string;
  signal?: AbortSignal;
  backoffMs?: number;
  journal?: TransferJournalHooks;
  onBytes?: (bytes: number, attempt: number) => void;
  fileMode?: OutputFileMode;
}
export interface TransferReceipt {
  bytes: number;
  sha256: string;
  verification: "local-only" | "remote-verified";
}

export class TransferError extends AppError {
  constructor(message: string, code: string, readonly retryable = false) {
    super(message, code);
  }
}

function integer(value: number, name: string, minimum: number, maximum: number) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new TransferError(`Invalid ${name}`, "TRANSFER_OPTIONS");
  }
  return value;
}

function checkSignal(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason;
}

function abortRace<T>(value: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void value.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    value.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
  });
}

async function settleClose(operation: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([operation.catch(() => {}), new Promise<void>(resolve => {
      timer = setTimeout(resolve, 100);
    })]);
  } finally { clearTimeout(timer); }
}

function within(child: string, root: string): boolean {
  const relative = path.relative(root, child);
  return relative === "" || (!relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative));
}

async function absent(file: string): Promise<void> {
  try {
    await fs.lstat(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new TransferError("Cannot inspect destination", "DESTINATION_INVALID");
  }
  throw new TransferError("Destination already exists; existing files are never overwritten", "DESTINATION_EXISTS");
}

/** @internal Original files are published by exclusive link, never overwrite rename. */
async function transferOnce(openOriginal: OpenOriginal, destination: string, options: TransferOptions, signal: AbortSignal, attemptNumber: number): Promise<TransferReceipt> {
  const reportBytes = (bytes: number) => {
    try { options.onBytes?.(bytes, attemptNumber); } catch { /* Reporting must not affect a transfer. */ }
  };
  reportBytes(0);
  const basename = path.basename(destination);
  if (!basename || basename === "." || basename === "..") throw new TransferError("Invalid destination filename", "DESTINATION_INVALID");
  const requestedParent = path.dirname(path.resolve(destination));
  const parent = await fs.realpath(requestedParent);
  const parentStat = await fs.lstat(requestedParent);
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) throw new TransferError("Destination parent is not a regular directory", "DESTINATION_INVALID");
  const root = options.destinationRoot === undefined ? parent : await fs.realpath(options.destinationRoot);
  if (!within(parent, root)) throw new TransferError("Destination escapes configured root", "DESTINATION_INVALID");
  const finalPath = path.join(parent, basename);
  await absent(finalPath);
  const expectedSize = options.expectedSize;
  const limit = options.maxBytes ?? Number.MAX_SAFE_INTEGER;
  const statfs = await fs.statfs(parent);
  const free = Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, statfs.bavail * statfs.bsize));
  if (free <= 0 || (expectedSize !== undefined && expectedSize > free)) throw new TransferError("Insufficient destination free space", "DISK_BUDGET");
  const budget = Math.min(limit, free);
  const local = createHash("sha256");
  const trusted = options.trustedDigest ? createHash(options.trustedDigest.algorithm) : undefined;
  const tempPath = path.join(parent, `.immich-${randomUUID()}.part`);
  let temp: Awaited<ReturnType<typeof fs.open>> | undefined;
  let owned: { dev: number; ino: number } | undefined;
  let journalOpened = false, prepared = false, committed = false;
  const fileMode = options.fileMode ?? PRIVATE_OUTPUT_MODE;
  if (fileMode !== PRIVATE_OUTPUT_MODE && ((parentStat.mode & 0o022) !== 0 || (process.getuid && parentStat.uid !== process.getuid()))) throw new OutputFileModeError();
  let siblingRemoved = false;
  let original: OriginalStream | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let count = 0;
  const controller = new AbortController();
  const relay = () => controller.abort(signal.reason);
  signal.addEventListener("abort", relay, { once: true });
  if (signal.aborted) relay();
  const attempt = controller.signal;
  const timer = setTimeout(() => controller.abort(new TransferError("Original transfer deadline exceeded", "TRANSFER_TIMEOUT", true)), options.timeoutMs);
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    checkSignal(attempt);
    const opening = openOriginal(attempt);
    // A transport that resolves after cancellation must release its response too.
    void opening.then((late) => { if (attempt.aborted && !original) void late.close().catch(() => {}); }, () => {});
    original = await abortRace(opening, attempt);
    const contentLength = original.contentLength;
    if (contentLength !== undefined && (!Number.isSafeInteger(contentLength) || contentLength < 0)) {
      throw new TransferError("Invalid original length", "INTEGRITY_LENGTH");
    }
    if (expectedSize !== undefined && contentLength !== undefined && expectedSize !== contentLength) {
      throw new TransferError("Original length does not match trusted size metadata", "INTEGRITY_LENGTH");
    }
    const announced = contentLength ?? expectedSize;
    if (announced !== undefined && announced > limit) throw new TransferError("Original exceeds configured size limit", "SIZE_LIMIT");
    if (announced !== undefined && announced > free) throw new TransferError("Insufficient destination free space", "DISK_BUDGET");
    checkSignal(attempt);
    if (options.journal) {
      await options.journal.begin({ tempPath, finalPath, parent: { dev: parentStat.dev, ino: parentStat.ino } });
      journalOpened = true;
    }
    temp = await fs.open(tempPath, "wx", 0o600);
    const info = await temp.stat();
    owned = { dev: info.dev, ino: info.ino };
    if (fileMode !== PRIVATE_OUTPUT_MODE && (info.mode & 0o7777 & ~PRIVATE_OUTPUT_MODE) !== 0) throw new OutputFileModeError();
    await options.journal?.opened(owned);
    reader = original.body.getReader();
    while (true) {
      checkSignal(attempt);
      idleTimer = setTimeout(() => controller.abort(new TransferError("Original body stopped making progress", "TRANSFER_IDLE", true)), options.idleTimeoutMs ?? options.timeoutMs);
      let read: Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>;
      try {
        read = await abortRace(reader.read(), attempt);
      } catch (err) {
        if (attempt.aborted) throw attempt.reason;
        if (err instanceof AppError) throw err;
        throw new TransferError("Original body interrupted", "TRANSFER_BODY", true);
      } finally {
        clearTimeout(idleTimer);
      }
      if (read.done) break;
      const chunk = read.value;
      if (!(chunk instanceof Uint8Array)) throw new TransferError("Invalid binary original body", "INTEGRITY_BODY");
      if (chunk.byteLength === 0) continue;
      const next = count + chunk.byteLength;
      if (!Number.isSafeInteger(next) || next > limit) throw new TransferError("Original exceeds configured size limit", "SIZE_LIMIT");
      if (next > budget) throw new TransferError("Original exceeds destination disk budget", "DISK_BUDGET");
      if (announced !== undefined && next > announced) throw new TransferError("Original body exceeds declared size", "INTEGRITY_LENGTH");
      local.update(chunk);
      trusted?.update(chunk);
      let offset = 0;
      while (offset < chunk.byteLength) {
        checkSignal(attempt);
        const result = await temp.write(chunk, offset, chunk.byteLength - offset);
        if (result.bytesWritten <= 0) throw new TransferError("Unable to write original", "FILE_WRITE");
        offset += result.bytesWritten;
      }
      count = next;
      reportBytes(count);
    }
    if (count === 0) throw new TransferError("Empty original body", "INTEGRITY_LENGTH");
    if (announced !== undefined && count !== announced) throw new TransferError("Original body truncated", "TRANSFER_TRUNCATED", true);
    if (options.trustedDigest && trusted?.digest("hex") !== options.trustedDigest.hex.toLowerCase()) throw new TransferError("Original checksum mismatch", "INTEGRITY_CHECKSUM");
    const sha256 = local.digest("hex");
    checkSignal(attempt);
    await temp.sync();
    if (fileMode === PRIVATE_OUTPUT_MODE) {
      await temp.close();
      temp = undefined;
    }
    const parentNow = await fs.lstat(parent);
    const tempNow = await fs.lstat(tempPath);
    if (parentNow.dev !== parentStat.dev || parentNow.ino !== parentStat.ino || !parentNow.isDirectory()
      || tempNow.dev !== owned.dev || tempNow.ino !== owned.ino || !tempNow.isFile()) {
      throw new TransferError("Destination directory changed during transfer", "DESTINATION_INVALID");
    }
    checkSignal(attempt);
    const receipt: TransferReceipt = { bytes: count, sha256, verification: options.trustedDigest ? "remote-verified" : "local-only" };
    if (options.journal) {
      await options.journal.prepared(receipt);
      prepared = true;
    }
    checkSignal(attempt);
    try {
      // Hard-link creation is atomic and refuses an existing destination on local filesystems.
      await fs.link(tempPath, finalPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new TransferError("Destination already exists; existing files are never overwritten", "DESTINATION_EXISTS");
      throw new TransferError("Atomic no-overwrite finalization failed", "FILE_PUBLISH");
    }
    if (fileMode !== PRIVATE_OUTPUT_MODE) {
      await finalizePublishedOutputMode(temp!, finalPath, tempPath, {dev: parentStat.dev, ino: parentStat.ino}, owned, fileMode);
      siblingRemoved = true;
    }
    // Flush directory metadata where supported; never delete the completed final file.
    const dir = await fs.open(parent, "r");
    try { await dir.sync(); }
    catch (err) {
      if (!["EINVAL", "ENOTSUP", "EBADF"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
    } finally { await dir.close(); }
    if (fileMode !== PRIVATE_OUTPUT_MODE) {
      const verified=await temp!.stat(), named=await fs.lstat(finalPath);
      if (!named.isFile() || named.isSymbolicLink() || named.dev!==owned.dev || named.ino!==owned.ino || verified.dev!==owned.dev || verified.ino!==owned.ino || verified.nlink!==1 || (verified.mode&0o7777)!==fileMode || (named.mode&0o7777)!==fileMode) throw new OutputFileModeError();
    }
    await options.journal?.committed();
    committed = true;
    if (siblingRemoved) await options.journal?.cleaned().catch(() => {});
    return receipt;
  } catch (err) {
    if (prepared && !committed) {
      if (err instanceof OutputFileModeError) throw err;
      if (attempt.reason instanceof CancellationError) throw attempt.reason;
      throw new TransferError("Prepared original requires durable reconciliation before retry", "TRANSFER_RECONCILE_REQUIRED");
    }
    if (attempt.aborted) throw attempt.reason;
    if (err instanceof AppError) throw err;
    throw new TransferError("Original transfer failed during file I/O", "FILE_IO");
  } finally {
    clearTimeout(timer);
    clearTimeout(idleTimer);
    signal.removeEventListener("abort", relay);
    // A cancelled or stalled read cannot block cancellation/cleanup.
    if (reader) {
      const cancellation = reader.cancel();
      try { reader.releaseLock(); } catch {}
      await settleClose(cancellation);
    }
    if (original) await settleClose(original.close());
    if (temp) await temp.close().catch(() => {});
    if (journalOpened && !prepared) {
      // A failed pre-publication attempt can be retried; no successful proof exists.
      await options.journal!.abandoned();
    }
    if (owned && (!prepared || committed)) {
      try {
        const currentParent = await fs.lstat(parent);
        const current = await fs.lstat(tempPath);
        if (currentParent.dev === parentStat.dev && currentParent.ino === parentStat.ino && current.dev === owned.dev && current.ino === owned.ino) {
          await fs.unlink(tempPath);
          if (committed) await options.journal?.cleaned();
        }
      } catch {}
    }
  }
}

function retryable(err: unknown): boolean {
  return err instanceof NetworkError || (err instanceof TransferError && err.retryable)
    || (err instanceof APIError && [429, 502, 503, 504].includes(err.statusCode));
}

export async function transferOriginal(openOriginal: OpenOriginal, destination: string, options: TransferOptions): Promise<TransferReceipt> {
  requireSupportedOutputMode(options.fileMode ?? PRIVATE_OUTPUT_MODE);
  integer(options.timeoutMs, "transfer deadline", 1, 600_000);
  integer(options.idleTimeoutMs ?? options.timeoutMs, "body idle deadline", 1, 600_000);
  const retries = integer(options.maxRetries ?? 0, "retry budget", 0, 10);
  if (options.maxBytes !== undefined) integer(options.maxBytes, "size limit", 1, Number.MAX_SAFE_INTEGER);
  if (options.expectedSize !== undefined) integer(options.expectedSize, "expected size", 0, Number.MAX_SAFE_INTEGER);
  if (options.trustedDigest) {
    const { algorithm, hex } = options.trustedDigest;
    if (!["sha1", "sha256"].includes(algorithm) || !(algorithm === "sha1" ? /^[0-9a-f]{40}$/i : /^[0-9a-f]{64}$/i).test(hex)) throw new TransferError("Unsupported trusted digest metadata", "INTEGRITY_CHECKSUM");
  }
  const controller = new AbortController();
  const cancel = () => controller.abort(new CancellationError());
  options.signal?.addEventListener("abort", cancel, { once: true });
  if (options.signal?.aborted) cancel();
  const signal = controller.signal;
  try {
    for (let attempt = 0; ; attempt++) {
      checkSignal(signal);
      try {
        return await transferOnce(openOriginal, destination, options, signal, attempt + 1);
      } catch (err) {
        checkSignal(signal);
        if (!retryable(err) || attempt >= retries) throw err;
        const retryAfter = err instanceof APIError ? (err as APIError & { retryAfterMs?: number }).retryAfterMs : undefined;
        if (err instanceof APIError && (err as APIError & { retryAfterInvalid?: boolean }).retryAfterInvalid) throw err;
        if (retryAfter !== undefined && (!Number.isFinite(retryAfter) || retryAfter < 0 || retryAfter > 10_000)) throw err;
        const base = integer(options.backoffMs ?? 500, "backoff", 0, 10_000);
        const delay = Math.min(10_000, Math.max(retryAfter ?? 0, base * 2 ** attempt + Math.floor(Math.random() * base)));
        await pause(delay, signal);
      }
    }
  } finally {
    options.signal?.removeEventListener("abort", cancel);
  }
}
