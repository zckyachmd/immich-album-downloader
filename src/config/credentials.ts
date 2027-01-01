import { ConfigurationError } from "../lib/errors";
import { readPrivateFile } from "./privateFiles";
import { validateApiKey, type ProfileStore, type Profile } from "./profiles";
import path from "node:path";

export interface CredentialOptions {
  apiKeyFile?: string;
  apiKeyStdin?: boolean;
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) throw new ConfigurationError("Pipe the key into --api-key-stdin or use the masked prompt.");
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.from(chunk);
    bytes += buffer.byteLength;
    if (bytes > 4096) throw new ConfigurationError("API key input exceeds the maximum size.");
    chunks.push(buffer);
  }
  return validateApiKey(Buffer.concat(chunks).toString("utf8"));
}

export async function explicitCredential(options: CredentialOptions, env = process.env): Promise<string | undefined> {
  const file = options.apiKeyFile ?? env.IMMICH_API_KEY_FILE;
  const methods = Number(file !== undefined) + Number(Boolean(options.apiKeyStdin)) + Number(env.IMMICH_API_KEY !== undefined);
  if (methods > 1) throw new ConfigurationError("Select exactly one API key input source.");
  if (file !== undefined) {
    if (process.platform === "win32") throw new ConfigurationError("Private key files require verified Windows ACL support; use environment or standard input.");
    try {
      if (!path.isAbsolute(file)) throw Error();
      return validateApiKey(readPrivateFile(file, 4096));
    } catch {
      throw new ConfigurationError("Could not read a private, absolute API key file.");
    }
  }
  if (options.apiKeyStdin) return readStdin();
  if (env.IMMICH_API_KEY !== undefined) return validateApiKey(env.IMMICH_API_KEY);
  return undefined;
}

export async function resolveCredential(store: ProfileStore, profile: Profile | undefined, options: CredentialOptions): Promise<string> {
  const explicit = await explicitCredential(options);
  if (explicit !== undefined) return explicit;
  const stored = profile ? store.getCredential(profile) : undefined;
  if (stored) return stored;
  throw new ConfigurationError("No API key available. Use login, IMMICH_API_KEY_FILE, IMMICH_API_KEY or --api-key-stdin.");
}
