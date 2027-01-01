import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { AppError } from "../lib/errors";

export const TRANSFER_JOURNAL_APPLICATION_ID = 0x494d4a31; // IMJ1, private transfer-journal schema
const OLD_SCOPE = /^[a-f0-9]{64}$/;
const MAX_SCOPE_ENTRIES = 10_000;
const blocked = () => new AppError("Pre-release transfer state requires explicit migration; no state or media was changed.", "STATE_SCOPE_UPGRADE_REQUIRED");
function info(file: string): fs.Stats | undefined {
  try { return fs.lstatSync(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw blocked(); }
}
function privateOwned(s: fs.Stats, directory: boolean): boolean {
  return (directory ? s.isDirectory() : s.isFile() && s.nlink === 1) && !s.isSymbolicLink() &&
    (process.platform === "win32" || ((s.mode & 0o077) === 0 && (!process.getuid || s.uid === process.getuid())));
}
function rootIdentity(output: string): string {
  const absolute = path.resolve(output);
  try { return fs.realpathSync(absolute); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return absolute; throw blocked(); }
}

function checkpointMarker(file: string, expected: fs.Stats): number | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const actual = fs.fstatSync(fd);
    if (!privateOwned(actual, false) || actual.dev !== expected.dev || actual.ino !== expected.ino) throw blocked();
    const header = Buffer.alloc(72);
    if (fs.readSync(fd, header, 0, header.length, 0) !== header.length || header.subarray(0, 16).toString("binary") !== "SQLite format 3\0") return undefined;
    return header.readUInt32BE(68);
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

/** Do not silently orphan prior unreleased rewrite journals. Published v1 history is separate. */
export function assertNoUnversionedRewriteJournal(current: string, output: string): void {
  const parent = path.dirname(current);
  const parentInfo = info(parent);
  if (!parentInfo) return;
  if (!privateOwned(parentInfo, true) || fs.realpathSync(parent) !== parent) throw blocked();
  const root = rootIdentity(output);
  const entries = fs.readdirSync(parent, { withFileTypes: true });
  if (entries.length > MAX_SCOPE_ENTRIES) throw blocked();
  for (const entry of entries) {
    if (!OLD_SCOPE.test(entry.name)) continue;
    const dir = path.join(parent, entry.name);
    const dirInfo = info(dir);
    if (!dirInfo || !privateOwned(dirInfo, true) || fs.realpathSync(dir) !== dir) continue;
    const file = path.join(dir, "transfer-journal.sqlite");
    const fileInfo = info(file);
    if (!fileInfo || !privateOwned(fileInfo, false)) continue;
    const marker = checkpointMarker(file, fileInfo);
    const wal = info(file + "-wal");
    // Known SQLite rewrite filename and an uncheckpointed WAL can make the
    // association unavailable; do not start a replacement scope in ambiguity.
    if (marker !== TRANSFER_JOURNAL_APPLICATION_ID) {
      if (marker === 0 && wal && privateOwned(wal, false) && wal.size > 0) throw blocked();
      continue;
    }
    let db: DatabaseSync | undefined;
    try {
      // Immutable read never creates SQLite sidecars. A pending WAL cannot be ignored
      // if the checkpointed metadata does not establish a different destination.
      db = new DatabaseSync(pathToFileURL(file).href + "?immutable=1", { readOnly: true });
      if (db.prepare("PRAGMA application_id").get()?.application_id !== TRANSFER_JOURNAL_APPLICATION_ID) throw blocked();
      const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
      const scope = db.prepare("SELECT root,scope_id FROM scope WHERE id=1").get();
      if (![1, 2, 3].includes(version) || scope?.scope_id !== entry.name || typeof scope?.root !== "string" || !path.isAbsolute(scope.root)) throw blocked();
      if (scope.root === root) throw blocked();
      // The scope row is immutable in the known rewrite journal versions; another
      // canonical root is not this destination, even if that journal has a WAL.
    } catch { throw blocked(); }
    finally { db?.close(); }
  }
}
