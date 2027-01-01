import { promises as fs } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { AppError, ConfigurationError } from "./errors";

export type OutputFileMode = 0o600 | 0o640 | 0o644;
export const PRIVATE_OUTPUT_MODE: OutputFileMode = 0o600;
export const validOutputFileMode = (value: unknown): value is OutputFileMode =>
  value === 0o600 || value === 0o640 || value === 0o644;
export function parseOutputFileMode(value: string): OutputFileMode {
  if (value === "0600") return 0o600;
  if (value === "0640") return 0o640;
  if (value === "0644") return 0o644;
  throw new ConfigurationError("File mode must be exactly 0600, 0640, or 0644.");
}
export const formatOutputFileMode = (mode: OutputFileMode): string => `0${mode.toString(8)}`;
export function requireSupportedOutputMode(mode: unknown): asserts mode is OutputFileMode {
  if (!validOutputFileMode(mode)) throw new ConfigurationError("Unsupported output file mode.");
  if (mode !== PRIVATE_OUTPUT_MODE && process.platform === "win32")
    throw new ConfigurationError("Shared output file modes require a POSIX filesystem.");
}
export class OutputFileModeError extends AppError {
  constructor() { super("Could not safely apply and verify the selected output mode; completed originals are preserved. Review filesystem permissions before resuming.", "FILE_MODE_FAILED"); }
}
interface Identity { dev: number; ino: number }
const same = (a: Identity, b: Identity) => a.dev === b.dev && a.ino === b.ino;
async function lstatOptional(file: string) {
  try { return await fs.lstat(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

/** Finalize only a completely verified, newly published inode that is still owned by this intent.
 * Never chmod a pathname; remove the exact private sibling before broadening its final link.
 */
export async function finalizePublishedOutputMode(
  handle: FileHandle, finalPath: string, tempPath: string,
  parentIdentity: Identity, owned: Identity, mode: OutputFileMode,
): Promise<void> {
  requireSupportedOutputMode(mode);
  if (mode === PRIVATE_OUTPUT_MODE) return;
  const parent = path.dirname(finalPath);
  const check = async () => {
    const directory = await fs.lstat(parent), named = await fs.lstat(finalPath), open = await handle.stat();
    if (!directory.isDirectory() || directory.isSymbolicLink() || !same(directory,parentIdentity)
      || (directory.mode & 0o022) !== 0 || (process.getuid && directory.uid !== process.getuid())
      || !named.isFile() || named.isSymbolicLink() || !same(named,owned)
      || !open.isFile() || !same(open,owned) || (process.getuid && open.uid !== process.getuid())) throw new OutputFileModeError();
    return open;
  };
  let changed = false;
  try {
    const initial = await check();
    const permission = initial.mode & 0o7777;
    // The initial stream was private, or a previous prepared recovery had already applied the exact requested mode.
    if (permission !== mode && (permission & ~PRIVATE_OUTPUT_MODE) !== 0) throw new OutputFileModeError();
    const sibling = await lstatOptional(tempPath);
    if (sibling) {
      if (path.dirname(tempPath) !== parent || !sibling.isFile() || sibling.isSymbolicLink() || !same(sibling,owned) || initial.nlink !== 2) throw new OutputFileModeError();
      await fs.unlink(tempPath);
    }
    const open = await check();
    if (open.nlink !== 1) throw new OutputFileModeError();
    if ((open.mode & 0o7777) !== mode) {
      changed = true;
      await handle.chmod(mode);
    }
    await handle.sync();
    const verified = await check();
    if (verified.nlink !== 1 || (verified.mode & 0o7777) !== mode) throw new OutputFileModeError();
  } catch {
    // If chmod was attempted but exact application could not be proven, restore privacy on the owned descriptor where possible.
    if (changed) {
      try { await handle.chmod(PRIVATE_OUTPUT_MODE); await handle.sync(); } catch {}
    }
    throw new OutputFileModeError();
  }
}
