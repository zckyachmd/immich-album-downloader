import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export function existsRegularFile(file: string): boolean {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Unsafe application file.");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function assertPrivate(stat: fs.Stats): void {
  if (process.platform === "win32") return;
  if ((stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) {
    throw new Error("Application file or directory must be private and owned by the current user.");
  }
}

export function ensurePrivateDirectory(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Unsafe application directory.");
  assertPrivate(stat);
  if (fs.realpathSync(dir) !== path.resolve(dir)) {
    throw new Error("Application directories must not traverse symbolic links.");
  }
}

export function readPrivateFile(file: string, bytes: number): string {
  if (!existsRegularFile(file)) throw new Error("Required application file is missing.");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > bytes) throw new Error("Invalid application file.");
    assertPrivate(stat);
    const buffer = Buffer.alloc(bytes + 1);
    let count = 0;
    while (count < buffer.length) {
      const read = fs.readSync(fd, buffer, count, buffer.length - count, null);
      if (read === 0) break;
      count += read;
    }
    if (count > bytes) throw new Error("Application file exceeds size limit.");
    return buffer.subarray(0, count).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

export function writePrivateFile(file: string, value: string): void {
  ensurePrivateDirectory(path.dirname(file));
  if (existsRegularFile(file)) assertPrivate(fs.lstatSync(file));
  const temp = path.join(path.dirname(file), "." + randomUUID() + ".tmp");
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, value, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, file);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}

export function removePrivateFile(file: string): boolean {
  if (!existsRegularFile(file)) return false;
  assertPrivate(fs.lstatSync(file));
  fs.unlinkSync(file);
  return true;
}

export function withPrivateLock<T>(lock: string, fn: () => T): T {
  ensurePrivateDirectory(path.dirname(lock));
  let fd: number;
  try {
    fd = fs.openSync(lock, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error("Configuration is locked by another operation. Retry after it finishes.");
    }
    throw error;
  }
  try {
    return fn();
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(lock);
  }
}
