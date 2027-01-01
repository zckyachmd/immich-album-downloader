import { createHash } from "node:crypto";
import { promises as fs, constants } from "node:fs";
import path from "node:path";
import { TransferError } from "./atomicTransfer";
import { CancellationError } from "./errors";

const MAX_COMPONENT_BYTES = 240;
const reserved = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;

function truncateUtf8(value: string, limit: number): string {
  let result = "";
  let bytes = 0;
  for (const char of value) {
    const n = Buffer.byteLength(char);
    if (bytes + n > limit) break;
    result += char;
    bytes += n;
  }
  return result;
}

export function safeComponent(value: unknown, fallback = "unnamed"): string {
  let name = typeof value === "string" ? Buffer.from(value, "utf8").toString("utf8").normalize("NFC") : fallback;
  name = name.replace(/[\u0000-\u001f\u007f-\u009f/\\?%*:|"<>]/g, "-")
    .replace(/\.{2,}/g, "-").replace(/^[.\s]+|[.\s]+$/g, "")
    .replace(/^-+|-+$/g, "").trim();
  if (!name || name === "." || name === "..") name = fallback;
  if (reserved.test(name.normalize("NFKC"))) name = "_" + name;
  return truncateUtf8(name, MAX_COMPONENT_BYTES).replace(/[.\s]+$/g, "") || fallback;
}

function suffix(name: string, id: string, length = 12): string {
  const ext = truncateUtf8(path.extname(name), 32);
  const stem = ext ? name.slice(0, -path.extname(name).length) : name;
  const token = "--" + createHash("sha256").update(id).digest("hex").slice(0, length);
  return truncateUtf8(stem, MAX_COMPONENT_BYTES - Buffer.byteLength(token + ext)) + token + ext;
}

function pathKey(name: string): string {
  return name.normalize("NFKC").toLowerCase();
}

export function albumComponent(name: unknown, id: string): string {
  // Album names are display labels, not unique IDs; always give each album its own root.
  const safe = safeComponent(name);
  const token = "--" + (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)
    ? id.toLowerCase() : createHash("sha256").update(id).digest("hex"));
  return truncateUtf8(safe, MAX_COMPONENT_BYTES - Buffer.byteLength(token)) + token;
}

export function assetComponents(assets: readonly { id: string; originalFileName?: string }[]): Map<string, string> {
  const entries = assets.map(a => ({ id: a.id, name: safeComponent(a.originalFileName) }));
  if (new Set(entries.map(e => e.id)).size !== entries.length) throw new TransferError("Duplicate album membership", "DUPLICATE_MEMBERSHIP");
  const counts = new Map<string, number>();
  for (const e of entries) counts.set(pathKey(e.name), (counts.get(pathKey(e.name)) ?? 0) + 1);
  const occupied = new Set(entries.map(e => pathKey(e.name)));
  const output = new Map<string, string>();
  for (const e of entries.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) {
    let name = e.name;
    if (counts.get(pathKey(name))! > 1) {
      for (let length = 12; ; length += 4) {
        if (length > 64) throw new TransferError("Cannot resolve a deterministic filename collision", "DESTINATION_COLLISION");
        name = suffix(e.name, e.id, length);
        if (!occupied.has(pathKey(name))) break;
      }
      occupied.add(pathKey(name));
    }
    output.set(e.id, name);
  }
  return output;
}

export async function prepareAlbumDirectory(outputDir: string, albumName: string): Promise<string> {
  const requested = path.resolve(outputDir);
  await fs.mkdir(requested, { recursive: true, mode: 0o700 });
  const rootInfo = await fs.lstat(requested);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new TransferError("Output root is not a regular directory", "DESTINATION_INVALID");
  const root = await fs.realpath(requested);
  if (!albumName || albumName === "." || albumName === ".." || path.basename(albumName) !== albumName) throw new TransferError("Invalid album directory", "DESTINATION_INVALID");
  const albumDir = path.join(root, albumName);
  try { await fs.mkdir(albumDir, { mode: 0o700 }); }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
  const info = await fs.lstat(albumDir);
  if (!info.isDirectory() || info.isSymbolicLink() || await fs.realpath(albumDir) !== albumDir) {
    throw new TransferError("Album directory resolves outside safe destination", "DESTINATION_INVALID");
  }
  return albumDir;
}

export async function inspectExisting(file: string, signal?: AbortSignal): Promise<{ exists: false } | { exists: true; bytes: number; sha256: string }> {
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    // O_NOFOLLOW where supported and inode checks prevent trusting a symbolic link.
    const before = await fs.lstat(file);
    if (!before.isFile() || before.isSymbolicLink()) throw new TransferError("Destination is not a regular file", "DESTINATION_EXISTS");
    handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stats = await handle.stat();
      if (stats.dev !== before.dev || stats.ino !== before.ino || !stats.isFile() || stats.size <= 0) throw new TransferError("Existing destination cannot be verified", "DESTINATION_EXISTS");
      const hash = createHash("sha256");
      const stream = handle.createReadStream({ autoClose: false, signal });
      let bytes = 0;
      for await (const chunk of stream) { hash.update(chunk); bytes += chunk.length; }
      const after = await handle.stat();
      const named = await fs.lstat(file);
      if (bytes !== stats.size || after.size !== stats.size || after.mtimeMs !== stats.mtimeMs || after.ctimeMs !== stats.ctimeMs || named.dev !== stats.dev || named.ino !== stats.ino) {
        throw new TransferError("Existing destination changed during verification", "DESTINATION_EXISTS");
      }
      return { exists: true, bytes, sha256: hash.digest("hex") };
    } finally {
      await handle.close();
    }
  } catch (err) {
    if (signal?.aborted) throw new CancellationError();
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { exists: false };
    if (err instanceof TransferError) throw err;
    throw new TransferError("Existing destination cannot be verified", "DESTINATION_EXISTS");
  }
}

/** Local evidence is deliberately namespaced; historical remote checksum rows cannot masquerade as it. */
export function localProof(asset: { id: string; checksum?: string }, filename: string, bytes: number, sha256: string): string {
  const identity = createHash("sha256").update(JSON.stringify([asset.id, filename, asset.checksum ?? null, bytes])).digest("hex");
  return `local-sha256-v1:${sha256}:${identity}`;
}
