import { constants, promises as fs, type Stats } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { performance } from "node:perf_hooks";
import { AppError, CancellationError } from "./errors";

const LOCK_DIR = ".immich-state";
const LOCK_FILE = "destination-lock.sqlite";
const MAX_WAIT_MS = 2_000;

export class DestinationLockError extends AppError {}
export interface DestinationLockOptions { timeoutMs?: number; signal?: AbortSignal; existingOnly?: boolean }
export interface DestinationLock {
  readonly root: string;
  assertHeld(): Promise<void>;
  release(): void;
}

function invalid(): DestinationLockError {
  return new DestinationLockError("Destination or lock metadata is unsafe", "DESTINATION_INVALID");
}
function failure(): DestinationLockError {
  return new DestinationLockError("Cannot establish destination coordination", "DESTINATION_LOCK_FAILED");
}
function notFound(error: unknown): boolean { return (error as NodeJS.ErrnoException)?.code === "ENOENT"; }
function same(a: Stats, b: Stats): boolean { return a.dev === b.dev && a.ino === b.ino; }
function checkCancellation(signal?: AbortSignal): void { if (signal?.aborted) throw new CancellationError(); }
function assertPrivate(info: Stats, directory: boolean): void {
  if (info.isSymbolicLink() || !(directory ? info.isDirectory() : info.isFile()) || (!directory && info.nlink !== 1)) throw invalid();
  if (process.platform !== "win32" && ((info.mode & 0o077) !== 0 || (process.getuid && process.getuid() !== info.uid))) throw invalid();
}
function assertRoot(info: Stats): void {
  if (!info.isDirectory() || info.isSymbolicLink()) throw invalid();
  if (process.platform !== "win32" && ((info.mode & 0o022) !== 0 || (process.getuid && process.getuid() !== info.uid))) throw invalid();
}
function busy(error: unknown): boolean {
  // SQLite uses low byte 5 for BUSY and 6 for LOCKED, including extended results.
  const native = error as { code?: string; errcode?: number };
  return native?.code === "ERR_SQLITE_ERROR" && typeof native.errcode === "number" && [5, 6].includes(native.errcode & 0xff);
}
function delay(ms: number, signal?: AbortSignal): Promise<void> {
  checkCancellation(signal);
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(new CancellationError()); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

/** Job-level local coordination. The permanent lock file is never unlinked or reclaimed by age/PID. */
export async function acquireDestinationLock(outputDir: string, options: DestinationLockOptions = {}): Promise<DestinationLock> {
  const timeoutMs = options.timeoutMs ?? 1_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_WAIT_MS) {
    throw new DestinationLockError("Invalid destination lock wait budget", "DESTINATION_LOCK_OPTIONS");
  }
  if (!outputDir.trim()) throw invalid();
  const requested = path.resolve(outputDir);
  if (requested === path.parse(requested).root) throw invalid();
  checkCancellation(options.signal);
  let db: DatabaseSync | undefined;
  let held = false;
  try {
    if (!options.existingOnly) await fs.mkdir(requested, { recursive: true, mode: 0o700 });
    const rootInfo = await fs.lstat(requested);
    assertRoot(rootInfo);
    const root = await fs.realpath(requested);
    if (root === path.parse(root).root || !same(rootInfo, await fs.lstat(root))) throw invalid();
    const directory = path.join(root, LOCK_DIR);
    if (!options.existingOnly) await fs.mkdir(directory, { mode: 0o700 }).catch(error => { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; });
    const directoryInfo = await fs.lstat(directory);
    assertPrivate(directoryInfo, true);
    if (await fs.realpath(directory) !== directory) throw invalid();
    const lockFile = path.join(directory, LOCK_FILE);
    if (!options.existingOnly) try {
      const handle = await fs.open(lockFile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
      try { assertPrivate(await handle.stat(), false); }
      finally { await handle.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const fileInfo = await fs.lstat(lockFile);
    assertPrivate(fileInfo, false);
    if (fileInfo.size !== 0) throw invalid();
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      try { await fs.lstat(lockFile + suffix); throw invalid(); }
      catch (error) { if (!notFound(error)) throw error; }
    }
    const checkIdentity = async () => {
      try {
        const rootNow = await fs.lstat(root), directoryNow = await fs.lstat(directory), fileNow = await fs.lstat(lockFile);
        assertRoot(rootNow);
        assertPrivate(directoryNow, true);
        assertPrivate(fileNow, false);
        if (!rootNow.isDirectory() || rootNow.isSymbolicLink() || !same(rootInfo, rootNow) || !same(directoryInfo, directoryNow) || !same(fileInfo, fileNow)) throw invalid();
      } catch (error) { if (notFound(error)) throw invalid(); throw error; }
    };
    await checkIdentity();
    checkCancellation(options.signal);
    db = new DatabaseSync(lockFile);
    db.exec("PRAGMA busy_timeout=0");
    // No application data is stored in this DB; retain no journal/wal after a hard kill.
    db.exec("PRAGMA journal_mode=MEMORY");
    const started = performance.now();
    for (;;) {
      checkCancellation(options.signal);
      try { db.exec("BEGIN IMMEDIATE"); held = true; break; }
      catch (error) {
        if (!busy(error)) throw error;
        const remaining = timeoutMs - (performance.now() - started);
        if (remaining <= 0) throw new DestinationLockError("Destination is busy with another operation; retry after it finishes", "DESTINATION_BUSY");
        await delay(Math.min(30, remaining), options.signal);
      }
    }
    await checkIdentity();
    checkCancellation(options.signal);
    const connection = db;
    return {
      root,
      async assertHeld() {
        if (!held) throw failure();
        try { await checkIdentity(); }
        catch (error) { if (error instanceof DestinationLockError) throw error; throw failure(); }
        if (!held) throw failure();
      },
      release() {
        if (!held) return;
        held = false;
        let releaseFailed = false;
        try { connection.exec("ROLLBACK"); } catch { releaseFailed = true; }
        try { connection.close(); } catch { releaseFailed = true; }
        if (releaseFailed) throw failure();
      },
    };
  } catch (error) {
    if (db) {
      if (held) { try { db.exec("ROLLBACK"); } catch { /* close still attempted */ } }
      try { db.close(); } catch { /* preserve original failure */ }
    }
    if (error instanceof AppError) throw error;
    if (options.existingOnly && notFound(error)) throw new DestinationLockError("Existing destination coordination is unavailable", "DESTINATION_UNAVAILABLE");
    throw failure();
  }
}
